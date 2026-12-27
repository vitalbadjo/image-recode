// edit-metadata/pdf: read, change and remove the metadata of a PDF without
// touching what its pages draw. A changed file is written again from the
// objects its catalog reaches, under their own numbers, and read back before
// it is given out.

import { MetadataError, damaged, type PdfErrorCode } from './errors.ts';
import { openPdf, type PdfFile } from './file.ts';
import {
  FIELDS,
  INFO,
  checkPdfEdit,
  conformanceOnly,
  dateOf,
  editXmpFields,
  isDate,
  pdfaPart,
  pdfDate,
  readXmpFields,
  textOf,
  textString,
  type Field,
  type PdfMetadataEdit,
  type PdfMetadataValues,
} from './fields.ts';
import {
  MARKUP,
  catalogOf,
  checkChangeable,
  cleanObjects,
  contentOf,
  eachDict,
  infoOf,
  isImportKey,
  jpegOf,
  jpegSegments,
  pagesOf,
  writePdf,
} from './document.ts';
import { Name, Num, Ref, Str, Stream, isDict, nameOf, type Dict, type Value } from './objects.ts';

export { MetadataError, type PdfErrorCode } from './errors.ts';
export type { PdfMetadataEdit, PdfMetadataValues } from './fields.ts';

/** Where an entry is stored in the PDF. */
export type PdfMetadataSource =
  /** The Info dictionary of the document. */
  | 'info'
  /** An XMP packet: the document's, or one of a page, a picture, a font. */
  | 'xmp'
  /** What an editing program keeps for itself (PieceInfo, LastModified). */
  | 'application-data'
  /** A small picture of a page, stored next to it. */
  | 'thumbnail'
  /** EXIF, XMP, a comment or other metadata inside a JPEG picture on a page. */
  | 'picture'
  /** Who made a layer (optional content), and with what. */
  | 'layer'
  /** What a page taken from another PDF says about that PDF: its file name, its Info. */
  | 'imported-page'
  /** Earlier versions of the document, kept in the file after it was changed in place. */
  | 'earlier-versions'
  /** The name of the person who wrote a comment. */
  | 'comment-author'
  /** A file attached to the document. Kept by `stripMetadata`. */
  | 'attachment'
  /** The PDF/A or PDF/UA mark a file carries. Kept by `stripMetadata`; a PDF/UA file needs its title set again after it. */
  | 'conformance';

export interface PdfMetadataEntry {
  source: PdfMetadataSource;
  name: string;
  /** The value as text; missing when it is binary or cannot be read. */
  value?: string;
  /** Bytes it takes in the file. */
  size: number;
}

export type PdfMetadataWarning =
  /** The file held earlier versions of the document; the new file holds only the latest. */
  'earlier-versions-removed';

export interface PdfMetadataInspection {
  /** 'pdf', or null when the file is not a PDF. */
  format: 'pdf' | null;
  editable: boolean;
  reason?: Exclude<PdfErrorCode, 'unsupported-field' | 'invalid-value'>;
  fields: PdfMetadataValues;
  /** Pages in the document; 0 when it cannot be read. */
  pages: number;
}

export interface PdfStripOptions {
  /** Also remove the names of the people who wrote comments. Default false: a comment without its author may lose its meaning. */
  commentNames?: boolean;
}

// ---- helpers -------------------------------------------------------------------

function isBlob(source: unknown): source is Blob {
  const blob = source as Partial<Blob> | null | undefined;
  return !!blob && typeof blob.arrayBuffer === 'function' && typeof blob.slice === 'function' && typeof blob.size === 'number';
}

async function open(source: Blob): Promise<PdfFile> {
  if (!isBlob(source)) throw new MetadataError('invalid-value', 'The file must be a File or a Blob; for a URL use `await (await fetch(url)).blob()`.');
  if (source.size > 128 << 20) throw new MetadataError('too-large', 'This PDF is larger than 128 MB.');
  return openPdf(new Uint8Array(await source.arrayBuffer()));
}

const rewrap = (source: Blob, bytes: Uint8Array): File => {
  const name = 'name' in source && typeof source.name === 'string' && source.name ? source.name : 'document.pdf';
  return new File([bytes as Uint8Array<ArrayBuffer>], name, { type: 'application/pdf' });
};

const encrypted = (pdf: PdfFile): void => {
  if (pdf.trailer.has('Encrypt')) throw new MetadataError('encrypted', 'This PDF is encrypted; its metadata cannot be read without the password.');
};

/** The document's XMP packet as text; undefined when there is none, null when it cannot be decoded. */
async function catalogXmp(pdf: PdfFile): Promise<string | null | undefined> {
  const stream = pdf.get(catalogOf(pdf).get('Metadata'));
  if (!(stream instanceof Stream)) return undefined;
  const data = await pdf.decode(stream);
  return data && new TextDecoder().decode(data);
}

/** Text of a string value, following a reference. */
const textIn = (pdf: PdfFile, value: Value | undefined): string | undefined => {
  const item = pdf.get(value);
  if (item instanceof Str) return textOf(item);
  if (item instanceof Name) return item.name;
  if (item instanceof Num) return item.text;
  return undefined;
};

async function fieldsOf(pdf: PdfFile): Promise<PdfMetadataValues> {
  const values: PdfMetadataValues = {};
  const info = infoOf(pdf);
  for (const field of FIELDS) {
    let text = info && textIn(pdf, info.get(INFO[field]));
    if (text !== undefined && (field === 'createdAt' || field === 'modifiedAt')) text = dateOf(text);
    if (text?.trim()) values[field] = text.trim();
  }
  const xml = await catalogXmp(pdf);
  if (xml) for (const [field, text] of Object.entries(readXmpFields(xml)) as [Field, string][]) values[field] ??= text;
  return values;
}

/** Checks that the rewritten file reads back as the same document. */
async function readBack(before: PdfFile, bytes: Uint8Array, check: (after: PdfFile) => Promise<boolean>): Promise<void> {
  const failed = (): MetadataError => damaged('could not be rewritten: the new copy did not read back as the same document');
  let after: PdfFile;
  try {
    after = await openPdf(bytes);
  } catch {
    throw failed();
  }
  const [was, now] = [pagesOf(before), pagesOf(after)];
  if (after.repaired || !was.length || was.length !== now.length) throw failed();
  for (let i = 0; i < was.length; i++) {
    const [a, b] = [contentOf(before, was[i]), contentOf(after, now[i])];
    if (a.length !== b.length || a.some((part, k) => part.length !== b[k].length || part.some((byte, j) => byte !== b[k][j]))) throw failed();
  }
  if (!(await check(after))) throw failed();
}

const nextNumber = (pdf: PdfFile): (() => number) => {
  let next = Math.max(numberOrZero(pdf.trailer.get('Size')), ...pdf.numbers().map((n) => n + 1), 1);
  return () => next++;
};
const numberOrZero = (value: Value | undefined): number => (value instanceof Num ? value.value : 0);

const xmpStream = (xml: string): Stream => {
  const dict: Dict = new Map<string, Value>([
    ['Type', new Name('Metadata')],
    ['Subtype', new Name('XML')],
  ]);
  return new Stream(dict, new TextEncoder().encode(xml));
};

// ---- the functions -------------------------------------------------------------

/** Read the fields `editMetadata` can change. Info wins where Info and XMP disagree. */
export async function readMetadata(source: Blob): Promise<PdfMetadataValues> {
  const pdf = await open(source);
  encrypted(pdf);
  return fieldsOf(pdf);
}

/**
 * Change document fields, in the Info dictionary and in the XMP packet (in a
 * PDF/A-4 file, which allows no Info, only in XMP, and Info is removed). A
 * value sets a field, null removes it, a missing key leaves it alone. What the
 * pages draw is copied byte for byte. Earlier versions of the document kept in
 * the file are left out of the new one.
 */
export async function editMetadata(source: Blob, edit: PdfMetadataEdit): Promise<{ file: File; warnings: PdfMetadataWarning[] }> {
  const pdf = await open(source);
  checkChangeable(pdf);
  const checked = checkPdfEdit(edit);
  const before = await fieldsOf(pdf);
  const wanted: PdfMetadataValues = { ...before };
  for (const [field, value] of Object.entries(checked) as [Field, string | null][]) {
    if (value === null) delete wanted[field];
    else wanted[field] = value;
  }
  if (FIELDS.every((f) => before[f] === wanted[f])) return { file: rewrap(source, pdf.bytes), warnings: [] };

  const number = nextNumber(pdf);
  const replace = new Map<number, Value>();
  const catalog = catalogOf(pdf);
  const xml = await catalogXmp(pdf);
  if (xml === null) throw damaged('has an XMP packet in a form this library cannot read');
  // PDF/A-4 allows no Info dictionary (ISO 19005-4, 6.1.3): there every field goes to XMP, and Info goes.
  const xmpOnly = xml !== undefined && pdfaPart(xml) === '4';
  // Info.
  let infoRef: Ref | undefined;
  if (!xmpOnly) {
    const was = pdf.trailer.get('Info');
    const info: Dict = new Map(infoOf(pdf) ?? []);
    for (const [field, value] of Object.entries(checked) as [Field, string | null][]) {
      if (value === null) info.delete(INFO[field]);
      else info.set(INFO[field], textString(field === 'createdAt' || field === 'modifiedAt' ? pdfDate(value) : value));
    }
    const infoNum = was instanceof Ref && isDict(pdf.object(was.num)) ? was.num : number();
    replace.set(infoNum, info);
    infoRef = new Ref(infoNum, pdf.gen(infoNum));
  }
  // XMP: with Info gone, it gets every field, also those only Info had.
  const xmpEdit: PdfMetadataEdit = xmpOnly ? Object.fromEntries(FIELDS.map((f) => [f, wanted[f] ?? null])) : checked;
  const metadata = catalog.get('Metadata');
  const xmpNum = metadata instanceof Ref && pdf.object(metadata.num) instanceof Stream ? metadata.num : number();
  const old = pdf.object(xmpNum);
  const stream = xmpStream(editXmpFields(xml, xmpEdit));
  if (old instanceof Stream) for (const [key, value] of old.dict) if (!['Filter', 'DecodeParms', 'Length', 'DL'].includes(key)) stream.dict.set(key, value);
  replace.set(xmpNum, stream);
  catalog.set('Metadata', new Ref(xmpNum, pdf.gen(xmpNum)));

  const bytes = await writePdf(pdf, { info: infoRef, replace, newId: false });
  await readBack(pdf, bytes, async (after) => {
    if (xmpOnly && after.trailer.has('Info')) return false;
    const now = await fieldsOf(after);
    // A date is written in the form PDF has, which keeps no fractions of a second.
    const plain = (f: Field, v: string | undefined): string | undefined => (v && f.endsWith('At') && isDate(v) ? dateOf(pdfDate(v)) : v);
    return FIELDS.every((f) => plain(f, now[f]) === plain(f, wanted[f]));
  });
  return { file: rewrap(source, bytes), warnings: pdf.versions > 1 ? ['earlier-versions-removed'] : [] };
}

/** Sources that `stripMetadata` keeps on purpose. */
const KEPT = new Set<PdfMetadataSource>(['attachment', 'conformance']);

/**
 * Remove the metadata of a PDF: Info, every XMP packet, what editing programs
 * keep for themselves, page thumbnails, metadata inside JPEG pictures, who made
 * the layers, what pages taken from other PDFs say about them, and earlier
 * versions. The file gets a new ID. Comments, attachments and the PDF/A and
 * PDF/UA marks stay (PDF/UA also needs a title, which goes: set it again); the names of comment authors go only with
 * `{ commentNames: true }`.
 */
export async function stripMetadata(source: Blob, options: PdfStripOptions = {}): Promise<{ file: File }> {
  const pdf = await open(source);
  checkChangeable(pdf);
  const commentNames = options?.commentNames === true;
  const xml = await catalogXmp(pdf);
  const conformance = xml ? conformanceOnly(xml) : null;
  await cleanObjects(pdf, commentNames);
  const replace = new Map<number, Value>();
  if (conformance) {
    const num = nextNumber(pdf)();
    replace.set(num, xmpStream(conformance));
    catalogOf(pdf).set('Metadata', new Ref(num, 0));
  }
  const bytes = await writePdf(pdf, { replace, newId: true });
  await readBack(pdf, bytes, async (after) => {
    const left = await entriesOf(after);
    return left.every((e) => KEPT.has(e.source) || (!commentNames && e.source === 'comment-author'));
  });
  return { file: rewrap(source, bytes) };
}

/**
 * Every piece of metadata in the PDF, one entry each. What `stripMetadata`
 * removes is all listed; after it, only attachments, the conformance and
 * (without `commentNames`) the comment authors are left.
 */
export async function listMetadata(source: Blob): Promise<PdfMetadataEntry[]> {
  const pdf = await open(source);
  encrypted(pdf);
  return entriesOf(pdf);
}

/** Look at a file before offering to edit it; never throws on a file it cannot read. */
export async function inspectMetadata(source: Blob): Promise<PdfMetadataInspection> {
  const inspection: PdfMetadataInspection = { format: null, editable: false, fields: {}, pages: 0 };
  let pdf: PdfFile;
  try {
    pdf = await open(source);
  } catch (error) {
    if (error instanceof MetadataError && error.code === 'unsupported-format') return inspection;
    if (error instanceof MetadataError && error.code === 'invalid-value') throw error;
    inspection.format = 'pdf';
    inspection.reason = error instanceof MetadataError && error.code !== 'unsupported-field' && error.code !== 'invalid-value' ? error.code : 'damaged';
    return inspection;
  }
  inspection.format = 'pdf';
  try {
    checkChangeable(pdf);
    inspection.pages = pagesOf(pdf).length;
    inspection.fields = await fieldsOf(pdf);
    inspection.editable = true;
  } catch (error) {
    inspection.reason = error instanceof MetadataError && error.code !== 'unsupported-field' && error.code !== 'invalid-value' ? error.code : 'damaged';
    if (inspection.reason === 'signed' || inspection.reason === 'xfa-form') {
      try {
        inspection.pages = pagesOf(pdf).length;
        inspection.fields = await fieldsOf(pdf);
      } catch {
        // the reason above is the one to give
      }
    }
  }
  return inspection;
}

// ---- listing ---------------------------------------------------------------------

const XMP_ID = /^(?:pdfaid|pdfuaid):/;

/** The properties of an XMP packet as [name, value, bytes]: attributes and the children of rdf:Description. */
function xmpProperties(xml: string): [string, string, number][] {
  const found: [string, string, number][] = [];
  for (const description of xml.matchAll(/<rdf:Description\b([^>]*?)(\/?)>/g)) {
    for (const [pair, key, a, b] of description[1].matchAll(/([\w.-]+:[\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      if (!/^(?:xmlns|rdf|xml):/.test(key)) found.push([key, a ?? b, pair.length]);
    }
    if (description[2]) continue;
    const end = xml.indexOf('</rdf:Description', description.index);
    const body = xml.slice(description.index + description[0].length, end < 0 ? undefined : end);
    let depth = 0;
    let start = 0;
    let name = '';
    for (const tag of body.matchAll(/<(\/?)([\w.-]+:[\w.-]+)[^>]*?(\/?)>/g)) {
      if (tag[1]) {
        if (--depth === 0) found.push([name, body.slice(start, tag.index).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(), tag.index + tag[0].length - start]);
      } else if (!tag[3]) {
        if (depth++ === 0) {
          name = tag[2];
          start = tag.index;
        }
      } else if (depth === 0) found.push([tag[2], '', tag[0].length]);
    }
  }
  return found;
}

const JPEG_NAMES: Record<number, string> = { 0xe1: 'APP1', 0xed: 'Photoshop (APP13)', 0xe2: 'APP2', 0xfe: 'Comment' };

async function entriesOf(pdf: PdfFile): Promise<PdfMetadataEntry[]> {
  const entries: PdfMetadataEntry[] = [];
  const add = (source: PdfMetadataSource, name: string, size: number, value?: string): void => {
    entries.push(value === undefined ? { source, name, size } : { source, name, size, value });
  };
  if (pdf.versions > 1) add('earlier-versions', 'Earlier versions', pdf.earlierBytes, String(pdf.versions - 1));
  const info = infoOf(pdf);
  if (info) {
    for (const [key, value] of info) {
      const item = pdf.get(value);
      add('info', key, item instanceof Str ? item.bytes.length : 0, textIn(pdf, value));
    }
  }
  const catalog = catalogOf(pdf);
  const xmps: [Stream, string][] = [];
  const jpegs: Stream[] = [];
  eachDict(pdf, [pdf.trailer.get('Root')!], (dict, _owner, stream) => {
    const xmp = pdf.get(dict.get('Metadata'));
    if (xmp instanceof Stream) xmps.push([xmp, dict === catalog ? 'document' : (nameOf(dict.get('Subtype')) ?? nameOf(dict.get('Type')) ?? 'object')]);
    const piece = pdf.get(dict.get('PieceInfo'));
    if (isDict(piece)) add('application-data', 'PieceInfo', 0, [...piece.keys()].join(', '));
    if (dict.has('LastModified')) add('application-data', 'LastModified', 0, textIn(pdf, dict.get('LastModified')));
    const thumb = pdf.get(dict.get('Thumb'));
    if (thumb instanceof Stream) add('thumbnail', 'Thumbnail', thumb.data.length);
    const creator = pdf.get(dict.get('CreatorInfo'));
    if (isDict(creator)) add('layer', 'CreatorInfo', 0, textIn(pdf, creator.get('Creator')));
    for (const [key, value] of dict) if (isImportKey(key)) add('imported-page', key, 0, textIn(pdf, value));
    if (MARKUP.has(nameOf(dict.get('Subtype')) ?? '') && dict.has('T')) add('comment-author', 'Author of a comment', 0, textIn(pdf, dict.get('T')));
    const files = pdf.get(dict.get('EF'));
    if (isDict(files)) {
      const embedded = pdf.get(files.get('UF') ?? files.get('F'));
      add('attachment', textIn(pdf, dict.get('UF') ?? dict.get('F')) ?? 'Attachment', embedded instanceof Stream ? embedded.data.length : 0);
    }
    if (stream && nameOf(dict.get('Subtype')) === 'Image') jpegs.push(stream);
  });
  for (const [stream, owner] of xmps) {
    if (owner !== 'document') {
      add('xmp', `XMP of ${owner}`, stream.data.length);
      continue;
    }
    const data = await pdf.decode(stream);
    if (!data) {
      add('xmp', 'XMP of document', stream.data.length);
      continue;
    }
    const properties = xmpProperties(new TextDecoder().decode(data));
    for (const [name, value, size] of properties) add(XMP_ID.test(name) ? 'conformance' : 'xmp', name, size, value);
    if (!properties.length) add('xmp', 'XMP of document', stream.data.length);
  }
  for (const stream of jpegs) {
    const data = await jpegOf(stream).catch(() => null);
    const segments = data && jpegSegments(data);
    for (const [marker, at, length] of segments ?? []) {
      const head = String.fromCharCode(...data!.subarray(at + 4, at + 4 + 29));
      const name = marker === 0xe1 ? (head.startsWith('Exif') ? 'EXIF' : head.startsWith('http://ns.adobe.com/xap/1.0/') ? 'XMP' : 'APP1') : (JPEG_NAMES[marker] ?? `APP${marker - 0xe0}`);
      add('picture', `${name} in a picture`, length, marker === 0xfe ? new TextDecoder().decode(data!.subarray(at + 4, at + length)) : undefined);
    }
  }
  return entries;
}
