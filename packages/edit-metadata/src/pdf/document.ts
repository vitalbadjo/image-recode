// A PDF document as this library changes it: the objects reachable from the
// catalog, written again under their own numbers into a file with one
// version. What earlier versions held, and every object nothing points at,
// is left behind.

import { MetadataError, damaged } from './errors.ts';
import { deflate, inflate, type PdfFile } from './file.ts';
import { Name, Num, Ref, Str, Stream, ascii, isDict, nameOf, valueText, writeObject, type Dict, type Value } from './objects.ts';

/** Most pages and page tree levels read. */
const PAGES_MAX = 100000;
const TREE_DEPTH_MAX = 64;
/** Most objects written. */
const WRITE_MAX = 1 << 21;

export const catalogOf = (pdf: PdfFile): Dict => {
  const catalog = pdf.get(pdf.trailer.get('Root'));
  if (!isDict(catalog)) throw damaged('has no catalog');
  return catalog;
};

/** The Info dictionary, or undefined. */
export const infoOf = (pdf: PdfFile): Dict | undefined => {
  const info = pdf.get(pdf.trailer.get('Info'));
  return isDict(info) ? info : undefined;
};

/** The page objects in order, as references where they are referenced. */
export function pagesOf(pdf: PdfFile): Dict[] {
  const pages: Dict[] = [];
  const seen = new Set<Dict>();
  const walk = (node: Value | undefined, depth: number): void => {
    const dict = pdf.get(node);
    if (!isDict(dict) || seen.has(dict)) return;
    if (depth > TREE_DEPTH_MAX) throw new MetadataError('too-large', 'This PDF has a page tree that is too deep.');
    seen.add(dict);
    const kids = pdf.get(dict.get('Kids'));
    if (Array.isArray(kids) && nameOf(dict.get('Type')) !== 'Page') {
      for (const kid of kids) walk(kid, depth + 1);
      return;
    }
    if (pages.length >= PAGES_MAX) throw new MetadataError('too-large', 'This PDF has more pages than this library reads.');
    pages.push(dict);
  };
  walk(catalogOf(pdf).get('Pages'), 0);
  return pages;
}

/** The bytes a page draws with, its content streams as stored, joined. */
export function contentOf(pdf: PdfFile, page: Dict): Uint8Array[] {
  const contents = pdf.get(page.get('Contents'));
  const list = Array.isArray(contents) ? contents.map((c) => pdf.get(c)) : [contents];
  return list.map((c) => (c instanceof Stream ? c.data : new Uint8Array(0)));
}

/** Refusals that come before any change. */
export function checkChangeable(pdf: PdfFile): void {
  if (pdf.trailer.has('Encrypt')) throw new MetadataError('encrypted', 'This PDF is encrypted; its metadata cannot be changed without the password.');
  const catalog = catalogOf(pdf);
  const form = pdf.get(catalog.get('AcroForm'));
  if (isDict(form)) {
    if (form.has('XFA')) throw new MetadataError('xfa-form', 'This PDF holds an XFA form, which keeps its own copy of the document data.');
    // SigFlags only says that a signature field exists; a field that was never signed holds no signature to break.
    if (hasSignature(pdf, pdf.get(form.get('Fields')), 0, new Set())) {
      throw new MetadataError('signed', 'This PDF is signed; changing it would break the signature.');
    }
  }
  const perms = pdf.get(catalog.get('Perms'));
  if (isDict(perms) && (perms.has('DocMDP') || perms.has('UR3'))) throw new MetadataError('signed', 'This PDF is signed; changing it would break the signature.');
}

function hasSignature(pdf: PdfFile, fields: Value | undefined, depth: number, seen: Set<Dict>): boolean {
  if (!Array.isArray(fields) || depth > TREE_DEPTH_MAX) return false;
  for (const item of fields) {
    const field = pdf.get(item);
    if (!isDict(field) || seen.has(field)) continue;
    seen.add(field);
    if (nameOf(field.get('FT')) === 'Sig' && field.has('V')) return true;
    if (hasSignature(pdf, pdf.get(field.get('Kids')), depth + 1, seen)) return true;
  }
  return false;
}

// ---- walking every object --------------------------------------------------

/** Call `visit` on every dictionary reachable from `roots`, once each, with the number of the object it is in. */
export function eachDict(pdf: PdfFile, roots: Value[], visit: (dict: Dict, owner: number, stream?: Stream) => void): Set<number> {
  const reached = new Set<number>();
  const seen = new Set<object>();
  const todo: [Value | undefined, number][] = roots.map((r) => [r, -1]);
  while (todo.length) {
    const [value, owner] = todo.pop()!;
    if (value instanceof Ref) {
      if (reached.has(value.num)) continue;
      const target = pdf.object(value.num);
      if (target === undefined) continue;
      reached.add(value.num);
      if (reached.size > WRITE_MAX) throw new MetadataError('too-large', 'This PDF has too many objects.');
      todo.push([target, value.num]);
      continue;
    }
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (value instanceof Stream) {
      visit(value.dict, owner, value);
      for (const [key, item] of value.dict) if (key !== 'Length') todo.push([item, owner]);
    } else if (isDict(value)) {
      visit(value, owner);
      for (const item of value.values()) todo.push([item, owner]);
    } else if (Array.isArray(value)) for (const item of value) todo.push([item, owner]);
  }
  return reached;
}

// ---- writing ---------------------------------------------------------------

const random = (): Str => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return new Str(bytes, true);
};

const joined = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** Runs of consecutive numbers, as [first, count]. */
const runs = (numbers: number[]): [number, number][] => {
  const found: [number, number][] = [];
  for (let i = 0; i < numbers.length; ) {
    let j = i;
    while (j + 1 < numbers.length && numbers[j + 1] === numbers[j] + 1) j++;
    found.push([numbers[i], j - i + 1]);
    i = j + 1;
  }
  return found;
};

/** Objects packed into one object stream. */
const PACK = 100;

/**
 * Write the document again: every object reachable from the catalog (and
 * from `info`, when there is one), under its own number. The table lists the
 * numbers in runs: a file that uses numbers 1 to 5 and 90000 gets two short
 * runs, not 90000 rows. A file that packed its objects into compressed object
 * streams gets them packed again, so that it does not grow; others get a plain
 * table, which every reader knows.
 */
export async function writePdf(pdf: PdfFile, options: { info?: Ref; replace?: Map<number, Value>; newId: boolean }): Promise<Uint8Array> {
  const replace = options.replace ?? new Map<number, Value>();
  const objectOf = (num: number): Value | undefined => (replace.has(num) ? replace.get(num) : pdf.object(num));
  const view: PdfFile = { ...pdf, object: objectOf, get: (v) => (v instanceof Ref ? objectOf(v.num) : v) };
  const root = pdf.trailer.get('Root') as Ref;
  const numbers = [...eachDict(view, options.info ? [root, options.info] : [root], () => undefined)].sort((a, b) => a - b);

  const trailer: Dict = new Map();
  trailer.set('Root', root);
  if (options.info) trailer.set('Info', options.info);
  const id = pdf.trailer.get('ID');
  trailer.set('ID', [!options.newId && Array.isArray(id) && id[0] instanceof Str ? id[0] : random(), random()]);

  const parts: Uint8Array[] = [ascii(`%PDF-${pdf.version}\n%\xe2\xe3\xcf\xd3\n`)];
  let at = parts[0].length;
  /** Where each object is: an offset, or [object stream, index]. */
  const places = new Map<number, number | [number, number]>();
  const put = (num: number, value: Value): void => {
    places.set(num, at);
    for (const part of writeObject(num, pdf.gen(num), value)) {
      parts.push(part);
      at += part.length;
    }
  };

  const packable = pdf.packed ? numbers.filter((num) => pdf.gen(num) === 0 && !(objectOf(num) instanceof Stream)) : [];
  const packing = new Set(packable);
  const loose = numbers.filter((num) => !packing.has(num));
  for (const num of loose) put(num, objectOf(num)!);
  if (!pdf.packed) {
    let table = 'xref\n0 1\n0000000000 65535 f \n';
    for (const [first, count] of runs(numbers)) {
      table += `${first} ${count}\n`;
      for (let num = first; num < first + count; num++) table += `${String(places.get(num)).padStart(10, '0')} ${String(pdf.gen(num)).padStart(5, '0')} n \n`;
    }
    trailer.set('Size', new Num((numbers[numbers.length - 1] ?? 0) + 1));
    parts.push(ascii(`${table}trailer\n${valueText(trailer)}\nstartxref\n${at}\n%%EOF\n`));
    return joined(parts);
  }

  let next = (numbers[numbers.length - 1] ?? 0) + 1;
  for (let i = 0; i < packable.length; i += PACK) {
    const group = packable.slice(i, i + PACK);
    const texts = group.map((num) => ascii(valueText(objectOf(num)!) + '\n'));
    let offset = 0;
    const head = group.map((num, k) => {
      const pair = `${num} ${offset}`;
      offset += texts[k].length;
      return pair;
    });
    const first = ascii(head.join(' ') + '\n');
    const num = next++;
    group.forEach((packed, k) => places.set(packed, [num, k]));
    const dict: Dict = new Map<string, Value>([
      ['Type', new Name('ObjStm')],
      ['N', new Num(group.length)],
      ['First', new Num(first.length)],
      ['Filter', new Name('FlateDecode')],
    ]);
    put(num, new Stream(dict, await deflate(joined([first, ...texts]))));
  }

  // The table as a stream: type, offset or object stream, generation or index.
  const xref = next;
  places.set(xref, at);
  const all = [...places.keys()].sort((a, b) => a - b);
  const width = Math.max(1, Math.ceil(Math.log2(at + 1) / 8));
  const rows = new Uint8Array((all.length + 1) * (3 + width));
  let row = 0;
  const write = (type: number, a: number, b: number): void => {
    rows[row++] = type;
    for (let k = width - 1; k >= 0; k--) rows[row++] = Math.floor(a / 256 ** k) & 255;
    rows[row++] = b >> 8;
    rows[row++] = b & 255;
  };
  write(0, 0, 65535);
  for (const num of all) {
    const place = places.get(num)!;
    if (Array.isArray(place)) write(2, place[0], place[1]);
    else write(1, place, num === xref ? 0 : pdf.gen(num));
  }
  trailer.set('Type', new Name('XRef'));
  trailer.set('Size', new Num(xref + 1));
  trailer.set('Index', [new Num(0), new Num(1), ...runs(all).flatMap(([first, count]) => [new Num(first), new Num(count)])]);
  trailer.set('W', [new Num(1), new Num(width), new Num(2)]);
  trailer.set('Filter', new Name('FlateDecode'));
  put(xref, new Stream(trailer, await deflate(rows)));
  parts.push(ascii(`startxref\n${places.get(xref)}\n%%EOF\n`));
  return joined(parts);
}

// ---- cleaning ------------------------------------------------------------------

/** Markup annotations: the ones whose /T is the name of the person who wrote them. */
export const MARKUP = new Set([
  'Text', 'FreeText', 'Line', 'Square', 'Circle', 'Polygon', 'PolyLine', 'Highlight', 'Underline', 'Squiggly',
  'StrikeOut', 'Stamp', 'Caret', 'Ink', 'FileAttachment', 'Sound', 'Redact', 'Polygon3D',
]);

/** Keys that are metadata wherever they stand. */
const DROPPED = ['Metadata', 'PieceInfo', 'LastModified', 'Thumb', 'CreatorInfo'];
/** What pdfTeX and LuaTeX leave in a page taken from another PDF: its file name and Info. */
export const isImportKey = (key: string): boolean => key.startsWith('PTEX.') || key === 'Info';

/** JPEG markers kept in a picture: JFIF (APP0) and Adobe (APP14), which say how its colours are stored. */
const KEPT_MARKERS = new Set([0xe0, 0xee]);

/** The segments of a JPEG that are metadata, as [offset, length]; null when it does not read as a JPEG. */
export function jpegSegments(data: Uint8Array): [number, number, number][] | null {
  if (data[0] !== 0xff || data[1] !== 0xd8) return null;
  const found: [number, number, number][] = [];
  let at = 2;
  while (at + 4 <= data.length) {
    if (data[at] !== 0xff) return null;
    const marker = data[at + 1];
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return found;
    const length = (data[at + 2] << 8) | data[at + 3];
    if (length < 2 || at + 2 + length > data.length) return null;
    if ((marker >= 0xe1 && marker <= 0xef && !KEPT_MARKERS.has(marker)) || marker === 0xfe) found.push([marker, at, 2 + length]);
    at += 2 + length;
  }
  return found;
}

/** The JPEG bytes inside a stream: the stored bytes for DCTDecode, unpacked for FlateDecode then DCTDecode. */
export async function jpegOf(stream: Stream): Promise<Uint8Array | null> {
  const filters = [stream.dict.get('Filter')].flat().map(nameOf);
  if (filters.length === 1 && (filters[0] === 'DCTDecode' || filters[0] === 'DCT')) return stream.data;
  if (filters.length === 2 && (filters[0] === 'FlateDecode' || filters[0] === 'Fl') && (filters[1] === 'DCTDecode' || filters[1] === 'DCT') && !stream.dict.has('DecodeParms')) {
    return (await inflate(stream.data, 32 << 20)) ?? null;
  }
  return null;
}

/** Remove what `stripMetadata` removes from the dictionaries and streams, in place. */
export async function cleanObjects(pdf: PdfFile, commentNames: boolean): Promise<void> {
  const jpegs: Stream[] = [];
  eachDict(pdf, [pdf.trailer.get('Root')!], (dict, _owner, stream) => {
    for (const key of DROPPED) dict.delete(key);
    for (const key of dict.keys()) if (isImportKey(key)) dict.delete(key);
    if (commentNames && MARKUP.has(nameOf(dict.get('Subtype')) ?? '')) dict.delete('T');
    if (stream && nameOf(dict.get('Subtype')) === 'Image') jpegs.push(stream);
  });
  for (const stream of jpegs) {
    const data = await jpegOf(stream);
    const segments = data && jpegSegments(data);
    if (!data || !segments?.length) continue;
    const out = new Uint8Array(data.length - segments.reduce((n, [, , length]) => n + length, 0));
    let from = 0;
    let to = 0;
    for (const [, at, length] of segments) {
      out.set(data.subarray(from, at), to);
      to += at - from;
      from = at + length;
    }
    out.set(data.subarray(from), to);
    // A picture that was compressed once more is compressed again, so that it does not grow.
    stream.data = data === stream.data ? out : await deflate(out);
  }
}
