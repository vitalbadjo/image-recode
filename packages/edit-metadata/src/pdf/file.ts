// Opening a PDF (ISO 32000-2, section 7.5): the cross-reference table or
// stream, every earlier version it points back to, object streams, and the
// trailer. A file whose table is wrong is read again by looking for its
// objects one by one, as viewers do. Every limit is checked: a hostile file
// may claim any length, nest without end or unpack to gigabytes.

import { MetadataError, damaged } from './errors.ts';
import { Num, Parser, Ref, Stream, Word, isDict, nameOf, numberOf, type Dict, type Value } from './objects.ts';

/** Largest file read, and most bytes one stream, or all of them together, may unpack to. */
export const FILE_MAX = 128 << 20;
export const STREAM_MAX = 32 << 20;
const DECODED_MAX = 128 << 20;
const OBJECTS_MAX = 1 << 21;
const VERSIONS_MAX = 1000;

const tooLarge = (what: string): MetadataError => new MetadataError('too-large', `This PDF ${what}.`);

type Entry = { kind: 'file'; offset: number; gen: number } | { kind: 'packed'; stream: number; index: number };

export interface PdfFile {
  bytes: Uint8Array;
  /** "1.7" and the like, from the header. */
  version: string;
  /** The trailer of the newest version, with what older ones add. */
  trailer: Dict;
  /** How many versions the file holds: 1 when it was never updated in place. */
  versions: number;
  /** Bytes before the newest version: what earlier versions take. */
  earlierBytes: number;
  /** The table was wrong and the objects were found by searching. */
  repaired: boolean;
  /** Some objects are packed into object streams. */
  packed: boolean;
  /** Numbers of every object the newest version defines. */
  numbers(): number[];
  /** The object with this number, or undefined. */
  object(num: number): Value | undefined;
  /** The generation number of an object, as the table gives it. */
  gen(num: number): number;
  /** Follow a reference; other values are given back as they are. */
  get(value: Value | undefined): Value | undefined;
  /** The decoded bytes of a stream with no filter or FlateDecode; null when it cannot be decoded. */
  decode(stream: Stream): Promise<Uint8Array | null>;
}

const latin1 = (bytes: Uint8Array, from: number, to: number): string => {
  let text = '';
  for (let at = from; at < to; at += 8192) text += String.fromCharCode(...bytes.subarray(at, Math.min(to, at + 8192)));
  return text;
};

const ENDSTREAM = Uint8Array.from('endstream', (c) => c.charCodeAt(0));

/** Where `word` first stands in bytes[from, to), or -1. */
function find(bytes: Uint8Array, word: Uint8Array, from: number, to: number): number {
  for (let at = bytes.indexOf(word[0], from); at >= 0 && at + word.length <= to; at = bytes.indexOf(word[0], at + 1)) {
    let k = 1;
    while (k < word.length && bytes[at + k] === word[k]) k++;
    if (k === word.length) return at;
  }
  return -1;
}

/** Unpack zlib data, at most `limit` bytes. Undefined when it is damaged before anything came out. */
export async function inflate(data: Uint8Array, limit: number, raw = false): Promise<Uint8Array | undefined> {
  if (typeof DecompressionStream !== 'function') throw new MetadataError('damaged', 'This runtime cannot unpack compressed PDF streams.');
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream(raw ? 'deflate-raw' : 'deflate'));
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge('has a stream that unpacks to more than this library reads');
      }
      parts.push(value);
    }
  } catch (error) {
    if (error instanceof MetadataError) throw error;
    // A stream cut short or with a wrong checksum: what came out is kept, as viewers do.
    if (!size) return raw ? undefined : inflate(data.subarray(2), limit, true);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Compress with zlib, for the object streams and tables this library writes. */
export async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Undo a PNG predictor (DecodeParms /Predictor 10 to 15). */
function unpredict(data: Uint8Array, columns: number, colors = 1, bits = 8): Uint8Array {
  const bpp = Math.max(1, Math.ceil((colors * bits) / 8));
  const row = Math.ceil((columns * colors * bits) / 8);
  const rows = Math.floor(data.length / (row + 1));
  const out = new Uint8Array(rows * row);
  for (let r = 0; r < rows; r++) {
    const type = data[r * (row + 1)];
    const src = data.subarray(r * (row + 1) + 1, (r + 1) * (row + 1));
    const at = r * row;
    for (let i = 0; i < row; i++) {
      const left = i >= bpp ? out[at + i - bpp] : 0;
      const up = r ? out[at - row + i] : 0;
      const upLeft = r && i >= bpp ? out[at - row + i - bpp] : 0;
      let value = src[i];
      if (type === 1) value += left;
      else if (type === 2) value += up;
      else if (type === 3) value += (left + up) >> 1;
      else if (type === 4) {
        const p = left + up - upLeft;
        const [pa, pb, pc] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      out[at + i] = value & 255;
    }
  }
  return out;
}

export async function openPdf(bytes: Uint8Array): Promise<PdfFile> {
  if (bytes.length > FILE_MAX) throw tooLarge(`is larger than ${FILE_MAX >> 20} MB`);
  const head = latin1(bytes, 0, Math.min(bytes.length, 1024));
  const start = head.indexOf('%PDF-');
  if (start < 0) throw new MetadataError('unsupported-format', 'This is not a PDF file.');
  const version = /^%PDF-(\d\.\d)/.exec(head.slice(start))?.[1] ?? '1.7';

  const entries = new Map<number, Entry>();
  let trailer: Dict = new Map();
  let versions = 0;
  let earliest = bytes.length;
  let decoded = 0;
  const packed = new Map<number, Map<number, Value>>();
  const cache = new Map<number, Value | undefined>();

  const decode = async (stream: Stream): Promise<Uint8Array | null> => {
    const filters = [stream.dict.get('Filter')].flat().map((f) => nameOf(f instanceof Ref ? undefined : f));
    let parms = stream.dict.get('DecodeParms');
    if (Array.isArray(parms)) parms = parms[0];
    let data = stream.data;
    if (filters.length > 1 || (filters.length === 1 && filters[0] !== undefined && filters[0] !== 'FlateDecode' && filters[0] !== 'Fl')) return null;
    if (filters[0]) {
      const out = await inflate(data, Math.min(STREAM_MAX, DECODED_MAX - decoded));
      if (!out) return null;
      decoded += out.length;
      data = out;
    }
    if (isDict(parms) && (numberOf(parms.get('Predictor')) ?? 1) >= 10) {
      data = unpredict(data, numberOf(parms.get('Columns')) ?? 1, numberOf(parms.get('Colors')) ?? 1, numberOf(parms.get('BitsPerComponent')) ?? 8);
    }
    return data;
  };

  /** The object at this offset: `n g obj value [stream … endstream]`. */
  const readAt = (offset: number, num?: number): [number, number, Value] => {
    const p = new Parser(bytes, offset);
    const n = p.value();
    const g = p.value();
    p.skip();
    if (!(n instanceof Num) || !(g instanceof Num) || p.word() !== 'obj') throw damaged('has a table entry that points at no object');
    if (num !== undefined && n.value !== num) throw damaged('has a table entry that points at another object');
    let value = p.value();
    if (value instanceof Word) {
      if (value.word === 'endobj') value = null;
      else throw damaged(`has "${value.word}" where an object should be`);
    }
    if (isDict(value) && p.peekWord('stream')) {
      p.skip();
      p.at += 6;
      // Some writers put spaces between "stream" and the end of the line.
      while (bytes[p.at] === 32 || bytes[p.at] === 9) p.at++;
      if (bytes[p.at] === 13) p.at++;
      if (bytes[p.at] === 10) p.at++;
      const from = p.at;
      let length = value.get('Length');
      if (length instanceof Ref && length.num !== n.value) {
        const entry = entries.get(length.num);
        if (entry?.kind === 'file') {
          try {
            length = readAt(entry.offset)[2];
          } catch {
            length = undefined;
          }
        }
      }
      let end = numberOf(length) ?? -1;
      const fits = (at: number): boolean => {
        const q = new Parser(bytes, at);
        q.skip();
        return q.word() === 'endstream';
      };
      if (end < 0 || from + end > bytes.length || !fits(from + end)) {
        // A wrong length: the data runs to the next "endstream".
        const marker = find(bytes, ENDSTREAM, from, Math.min(bytes.length, from + STREAM_MAX + 64));
        if (marker < 0) throw damaged('has a stream without an end');
        end = marker - from;
        if (bytes[from + end - 1] === 10) end--;
        if (bytes[from + end - 1] === 13) end--;
      }
      value = new Stream(value, bytes.subarray(from, from + end));
    }
    return [n.value, g.value, value];
  };

  /** Read a classic table at `at`; returns its trailer. */
  const readTable = (at: number): Dict => {
    const p = new Parser(bytes, at);
    p.skip();
    if (p.word() !== 'xref') throw damaged('has a cross-reference table that is not there');
    for (;;) {
      p.skip();
      const save = p.at;
      const first = p.word();
      if (first === 'trailer') break;
      p.skip();
      const count = Number(p.word());
      if (!/^\d+$/.test(first) || !Number.isInteger(count) || count < 0) {
        p.at = save;
        throw damaged('has a cross-reference table that cannot be read');
      }
      if (count > OBJECTS_MAX) throw tooLarge('has too many objects');
      for (let i = 0; i < count; i++) {
        p.skip();
        const offset = Number(p.word());
        p.skip();
        const gen = Number(p.word());
        p.skip();
        const kind = p.word();
        const num = Number(first) + i;
        if (kind === 'n' && !entries.has(num) && offset > 0) entries.set(num, { kind: 'file', offset, gen });
        else if (kind === 'f' && !entries.has(num)) entries.set(num, { kind: 'file', offset: 0, gen: -1 });
        else if (kind !== 'n' && kind !== 'f') throw damaged('has a cross-reference entry that cannot be read');
      }
    }
    const dict = p.value();
    if (!isDict(dict)) throw damaged('has a trailer that is not a dictionary');
    return dict;
  };

  /** Read a cross-reference stream at `at`; returns its dictionary. */
  const readStream = async (at: number): Promise<Dict> => {
    const [, , value] = readAt(at);
    if (!(value instanceof Stream) || nameOf(value.dict.get('Type')) !== 'XRef') throw damaged('has a cross-reference stream that is not there');
    const data = await decode(value);
    const widths = value.dict.get('W');
    if (!data || !Array.isArray(widths)) throw damaged('has a cross-reference stream that cannot be read');
    const w = widths.map((x) => numberOf(x) ?? 0);
    const size = numberOf(value.dict.get('Size')) ?? 0;
    const index = (value.dict.get('Index') as Value[] | undefined)?.map((x) => numberOf(x) ?? 0) ?? [0, size];
    const field = (from: number, width: number): number => {
      let n = 0;
      for (let i = 0; i < width; i++) n = n * 256 + data[from + i];
      return n;
    };
    const row = w[0] + w[1] + w[2];
    let pos = 0;
    for (let k = 0; k + 1 < index.length; k += 2) {
      if (index[k + 1] > OBJECTS_MAX) throw tooLarge('has too many objects');
      for (let i = 0; i < index[k + 1]; i++, pos += row) {
        if (pos + row > data.length) throw damaged('has a cross-reference stream that is cut short');
        const num = index[k] + i;
        const type = w[0] ? field(pos, w[0]) : 1;
        const a = field(pos + w[0], w[1]);
        const b = field(pos + w[0] + w[1], w[2]);
        if (entries.has(num)) continue;
        if (type === 1) entries.set(num, { kind: 'file', offset: a, gen: b });
        else if (type === 2) entries.set(num, { kind: 'packed', stream: a, index: b });
        else if (type === 0) entries.set(num, { kind: 'file', offset: 0, gen: -1 });
      }
    }
    return value.dict;
  };

  const merge = (dict: Dict): void => {
    for (const [key, value] of dict) if (!trailer.has(key)) trailer.set(key, value);
  };

  /** Every "n g obj" in the file, the last one of each number winning: what a viewer does when the table is wrong. */
  let scanned: Map<number, Entry & { kind: 'file' }> | undefined;
  const scan = (): Map<number, Entry & { kind: 'file' }> => {
    if (scanned) return scanned;
    scanned = new Map();
    const text = latin1(bytes, 0, bytes.length);
    const header = /(?:^|[^\d])(\d{1,10})[ \t\r\n\f\0]+(\d{1,5})[ \t\r\n\f\0]+obj(?![A-Za-z])/g;
    for (let m = header.exec(text); m; m = header.exec(text)) {
      if (scanned.size > OBJECTS_MAX) throw tooLarge('has too many objects');
      scanned.set(Number(m[1]), { kind: 'file', offset: m.index + (/^\d/.test(m[0]) ? 0 : 1), gen: Number(m[2]) });
    }
    return scanned;
  };

  let repaired = false;
  try {
    const tail = latin1(bytes, Math.max(0, bytes.length - 2048), bytes.length);
    const found = /startxref\s+(\d+)/g;
    let last: RegExpExecArray | null = null;
    for (let m = found.exec(tail); m; m = found.exec(tail)) last = m;
    if (!last) throw damaged('has no startxref');
    const seen = new Set<number>();
    let at: number | undefined = Number(last[1]) + start;
    while (at !== undefined) {
      if (seen.has(at) || at >= bytes.length) throw damaged('has a loop in its versions');
      if (++versions > VERSIONS_MAX) throw tooLarge('has too many versions');
      seen.add(at);
      earliest = Math.min(earliest, at);
      const p = new Parser(bytes, at);
      p.skip();
      const dict = p.word() === 'xref' ? readTable(at) : await readStream(at);
      // A file written for both kinds of readers points at a stream as well.
      const hybrid = numberOf(dict.get('XRefStm'));
      if (hybrid !== undefined) await readStream(hybrid + start).catch(() => undefined);
      merge(dict);
      const prev = numberOf(dict.get('Prev'));
      at = prev === undefined ? undefined : prev + start;
    }
    if (!(trailer.get('Root') instanceof Ref)) throw damaged('has no catalog');
    // A table whose offsets are wrong by the bytes in front of %PDF is common; others are a sign to search.
    for (const [num, entry] of entries) {
      if (entry.kind === 'file' && entry.gen >= 0) {
        entry.offset += start;
        if (num === (trailer.get('Root') as Ref).num && !isDict(readAt(entry.offset, num)[2])) throw damaged('has no catalog');
      }
    }
  } catch (error) {
    if (error instanceof MetadataError && error.code === 'too-large') throw error;
    // Search the file for its objects.
    repaired = true;
    entries.clear();
    trailer = new Map();
    versions = 1;
    earliest = bytes.length;
    const text = latin1(bytes, 0, bytes.length);
    for (const [num, entry] of scan()) entries.set(num, entry);
    const trailers = /trailer[\s\0]*<</g;
    for (let m = trailers.exec(text); m; m = trailers.exec(text)) {
      try {
        const dict = new Parser(bytes, m.index + 7).value();
        if (isDict(dict)) for (const [key, value] of dict) trailer.set(key, value);
      } catch {
        // another trailer may do
      }
    }
    for (const [num, entry] of entries) {
      if (entry.kind !== 'file') continue;
      try {
        const [, , value] = readAt(entry.offset, num);
        if (value instanceof Stream && nameOf(value.dict.get('Type')) === 'XRef') {
          for (const key of ['Root', 'Info', 'ID', 'Encrypt']) if (value.dict.has(key)) trailer.set(key, value.dict.get(key)!);
        }
        if (value instanceof Stream && nameOf(value.dict.get('Type')) === 'ObjStm') {
          const nums = await header(value, num);
          for (const [i, n] of nums.entries()) if (!entries.has(n)) entries.set(n, { kind: 'packed', stream: num, index: i });
        }
        if (!(trailer.get('Root') instanceof Ref) && isDict(value) && nameOf(value.get('Type')) === 'Catalog') trailer.set('Root', new Ref(num, entry.gen));
      } catch (inner) {
        if (inner instanceof MetadataError && inner.code === 'too-large') throw inner;
        entries.delete(num);
      }
    }
    if (!(trailer.get('Root') instanceof Ref)) throw damaged('is damaged: its catalog cannot be found');
  }

  /** The object numbers in an object stream, in order; the objects themselves go to `packed`. */
  async function header(stream: Stream, num: number): Promise<number[]> {
    const known = packed.get(num);
    if (known) return [...known.keys()];
    const data = await decode(stream);
    const n = numberOf(stream.dict.get('N')) ?? 0;
    const first = numberOf(stream.dict.get('First')) ?? 0;
    if (!data || n > OBJECTS_MAX || first > data.length) throw damaged('has an object stream that cannot be read');
    const p = new Parser(data);
    const pairs: [number, number][] = [];
    for (let i = 0; i < n; i++) {
      const a = p.value();
      const b = p.value();
      if (!(a instanceof Num) || !(b instanceof Num)) throw damaged('has an object stream that cannot be read');
      pairs.push([a.value, b.value]);
    }
    const objects = new Map<number, Value>();
    for (const [i, [objNum, offset]] of pairs.entries()) {
      const end = i + 1 < pairs.length ? first + pairs[i + 1][1] : data.length;
      try {
        const value = new Parser(data, first + offset, Math.max(first + offset, end)).value();
        if (!(value instanceof Word)) objects.set(objNum, value);
      } catch (error) {
        if (error instanceof MetadataError && error.code === 'too-large') throw error;
      }
    }
    packed.set(num, objects);
    return pairs.map(([objNum]) => objNum);
  }

  // Object streams are unpacked now, so that every later read is synchronous.
  const streams = new Set<number>();
  for (const entry of entries.values()) if (entry.kind === 'packed') streams.add(entry.stream);
  for (const num of streams) {
    const entry = entries.get(num);
    if (entry?.kind !== 'file' || entry.gen < 0) continue;
    try {
      const [, , value] = readAt(entry.offset, num);
      if (value instanceof Stream) await header(value, num);
    } catch (error) {
      if (error instanceof MetadataError && error.code === 'too-large') throw error;
    }
  }

  const object = (num: number): Value | undefined => {
    if (cache.has(num)) return cache.get(num);
    const entry = entries.get(num);
    let value: Value | undefined;
    if (entry?.kind === 'file' && entry.gen >= 0) {
      try {
        value = readAt(entry.offset, num)[2];
      } catch (error) {
        if (error instanceof MetadataError && error.code === 'too-large') throw error;
        // The table points at the wrong place: look for the object itself.
        const found = scan().get(num);
        try {
          if (!found || found.offset === entry.offset) throw error;
          value = readAt(found.offset, num)[2];
          entries.set(num, found);
        } catch (inner) {
          if (inner instanceof MetadataError && inner.code === 'too-large') throw inner;
          throw damaged(`has object ${num}, which cannot be read`);
        }
      }
    } else if (entry?.kind === 'packed') value = packed.get(entry.stream)?.get(num);
    else {
      // Referenced but not in the table, or marked free: a viewer looks for it in the file.
      const found = scan().get(num);
      if (found) {
        try {
          value = readAt(found.offset, num)[2];
          entries.set(num, found);
        } catch (error) {
          if (error instanceof MetadataError && error.code === 'too-large') throw error;
        }
      }
    }
    cache.set(num, value);
    return value;
  };

  return {
    bytes,
    version,
    trailer,
    versions,
    earlierBytes: versions > 1 ? earliest : 0,
    repaired,
    packed: [...entries.values()].some((e) => e.kind === 'packed'),
    numbers: () => [...entries].filter(([, e]) => e.kind === 'packed' || e.gen >= 0).map(([num]) => num),
    object,
    gen: (num) => {
      const entry = entries.get(num);
      return entry?.kind === 'file' ? Math.max(0, entry.gen) : 0;
    },
    get: (value) => (value instanceof Ref ? object(value.num) : value),
    decode,
  };
}

