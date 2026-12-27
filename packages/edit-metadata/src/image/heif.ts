// Metadata of HEIC and AVIF files (ISO/IEC 23008-12): EXIF and XMP are items
// of the `meta` box that describe the picture (a 'cdsc' reference), their
// bytes stored in an `mdat` or `idat` box and found through `iloc`.
//
// Nothing that holds the picture moves where it can be helped:
// - removing: the bytes of the metadata are set to zero, its entries leave
//   `iinf`, `iloc` and `iref`, and a `free` box takes up what the `meta` box
//   no longer needs, so every offset in the file stays right. Boxes at the
//   top that are not part of the picture (Content Credentials in a `uuid`
//   box, `sefd` of some phones, ones this library does not know) become
//   `free` boxes with zeros in them.
// - editing: the old bytes are set to zero and the new ones go to a new
//   `mdat` box at the end of the file. When the `meta` box grows (a new EXIF
//   item, wider offsets), the picture data after it moves, and its offsets in
//   `iloc` are moved with it; a file with a `moov` box, whose own offsets
//   would then be wrong, is refused, and so is one whose last box runs to
//   the end of the file without a size.

import { readExif, editExif } from './fields.ts';
import { MetadataError } from './errors.ts';
import { Reader, parseHeif, type Heif } from './heif-boxes.ts';
import { brandsOf } from './heif-brands.ts';
import { readXmp, editXmp } from './xmp-fields.ts';
import type { MetadataEdit, MetadataValues } from './types.ts';

export type HeifFormat = 'heic' | 'avif';

const damaged = (why = 'is damaged or cut short'): MetadataError => new MetadataError('damaged', `This HEIC or AVIF file ${why}.`);
const fail = (): MetadataError => damaged();

/** Boxes at the top of a file that belong to the picture or are empty already; the rest is metadata. */
const KEEP = new Set(['ftyp', 'meta', 'mdat', 'free', 'skip', 'moov', 'moof', 'mfra', 'styp', 'sidx', 'ssix', 'pdin', 'prft', 'emsg']);
/** The Content Credentials box: 'uuid' with this user type (C2PA specification, "Embedding manifests into BMFF"). */
const C2PA_UUID = [0xd8, 0xfe, 0xc3, 0xd6, 0x1b, 0x0e, 0x48, 0x3c, 0x92, 0x97, 0x58, 0x28, 0x87, 0x7e, 0xc4, 0x81];
const XMP_MIME = 'application/rdf+xml';

/** 'heic' or 'avif' for a HEIF file, told from its brands; null for anything else. */
export function heifFormat(file: Uint8Array): HeifFormat | null {
  const brands = brandsOf(file.subarray(0, 4096));
  if (!brands) return null;
  if (/^avi[fs]$/.test(brands[0])) return 'avif';
  if (/^(hei[cxms]|hev[cmsx])$/.test(brands[0])) return 'heic';
  if (brands.some((brand) => /^avi[fs]$/.test(brand))) return 'avif';
  if (brands.some((brand) => /^(hei[cxms]|hev[cmsx]|mif1|msf1)$/.test(brand))) return 'heic';
  return null;
}

interface Box {
  type: string;
  start: number;
  /** Where the content begins, after the size, type and (for 'uuid') nothing more. */
  body: number;
  end: number;
  /** The size field says 0: the box runs to the end of what holds it. */
  open: boolean;
}

function boxes(file: Uint8Array, from: number, to: number): Box[] {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const list: Box[] = [];
  for (let at = from; at < to; ) {
    if (at + 8 > to) throw fail();
    let size = view.getUint32(at);
    const type = String.fromCharCode(...file.subarray(at + 4, at + 8));
    let body = at + 8;
    if (size === 1) {
      if (at + 16 > to) throw fail();
      size = view.getUint32(at + 8) * 2 ** 32 + view.getUint32(at + 12);
      body = at + 16;
    } else if (!size) size = to - at;
    if (size < body - at || at + size > to) throw fail();
    list.push({ type, start: at, body, end: at + size, open: !view.getUint32(at) });
    at += size;
  }
  return list;
}

const isC2pa = (file: Uint8Array, box: Box): boolean => box.type === 'uuid' && C2PA_UUID.every((byte, i) => file[box.body + i] === byte);

/** One entry of 'iloc': [extent index, offset, length] per extent. */
interface Location {
  id: number;
  method: number;
  reference: number;
  base: number;
  extents: [number, number, number][];
}

/** Everything the writer needs to know about a file. */
interface Layout {
  heif: Heif;
  top: Box[];
  meta: Box;
  children: Box[];
  idat?: Box;
  iinf: { version: number; entries: [id: number, box: Box][] };
  iloc: { version: number; sizes: number; entries: Location[] };
  iref: { version: number; links: [type: string, from: number, to: number[]][] };
  /** Items that are pictures: everything but EXIF and XMP. */
  pictures: Set<number>;
  /** EXIF and XMP items that describe the picture; XMP of an auxiliary picture (depth, HDR gain map) is not here. */
  exif: number[];
  xmp: number[];
  /** Items whose bytes are metadata that stripping removes: the two above and EXIF of anything. */
  removable: number[];
}

function layout(file: Uint8Array): Layout {
  const heif = parseHeif(file, fail);
  const top = boxes(file, 0, file.length);
  const meta = top.find((box) => box.type === 'meta')!;
  const children = boxes(file, meta.body + 4, meta.end);
  const at = (box: Box): Reader => new Reader(file, box.body, box.end);
  const result: Layout = {
    heif,
    top,
    meta,
    children,
    idat: children.find((box) => box.type === 'idat'),
    iinf: { version: 0, entries: [] },
    iloc: { version: 0, sizes: 0x4400, entries: [] },
    iref: { version: 0, links: [] },
    pictures: new Set(),
    exif: [],
    xmp: [],
    removable: [],
  };
  for (const box of children) {
    const r = at(box);
    if (box.type === 'iinf') {
      result.iinf.version = r.full()[0];
      r.number(result.iinf.version ? 4 : 2);
      for (const entry of boxes(file, r.at, box.end)) {
        const e = at(entry);
        const [version] = e.full();
        result.iinf.entries.push([e.number(version > 2 ? 4 : 2), entry]);
      }
    } else if (box.type === 'iloc') {
      const [version] = r.full();
      const sizes = r.number(2);
      result.iloc = { version, sizes, entries: [] };
      const sizeOf = (shift: number): number => (sizes >> shift) & 15;
      for (let count = r.number(version < 2 ? 2 : 4); count > 0; count--) {
        const id = r.number(version < 2 ? 2 : 4);
        const method = version ? r.number(2) & 15 : 0;
        const reference = r.number(2);
        const base = r.number(sizeOf(4));
        const extents: [number, number, number][] = [];
        for (let extent = r.number(2); extent > 0; extent--) {
          const index = version ? r.number(sizeOf(0)) : 0;
          extents.push([index, r.number(sizeOf(12)), r.number(sizeOf(8))]);
        }
        result.iloc.entries.push({ id, method, reference, base, extents });
      }
    } else if (box.type === 'iref') {
      result.iref.version = r.full()[0];
      const wide = result.iref.version ? 4 : 2;
      for (const link of boxes(file, r.at, box.end)) {
        const l = at(link);
        const from = l.number(wide);
        const to: number[] = [];
        for (let count = l.number(2); count > 0; count--) to.push(l.number(wide));
        result.iref.links.push([link.type, from, to]);
      }
    }
  }
  const auxiliary = new Set(result.iref.links.filter((link) => link[0] === 'auxl').map((link) => link[1]));
  for (const [id, item] of heif.items) {
    const isExif = item.type === 'Exif';
    const isXmp = item.type === 'mime' && item.mime === XMP_MIME;
    if (!isExif && !isXmp) {
      result.pictures.add(id);
      continue;
    }
    const targets = heif.references(id, 'cdsc');
    const ofPicture = targets.includes(heif.primary);
    if (isExif && ofPicture) result.exif.push(id);
    if (isXmp && ofPicture) result.xmp.push(id);
    // XMP that only describes auxiliary pictures says how to show them (an HDR gain map, a depth map) and stays.
    if (isExif || !targets.length || !targets.every((target) => auxiliary.has(target))) result.removable.push(id);
  }
  return result;
}

/** The ranges of the file an item's bytes take, as [start, end]. */
function rangesOf(file: Uint8Array, l: Layout, location: Location): [number, number][] {
  if (location.method > 1 || (location.method && !l.idat)) throw fail();
  const from = location.method ? l.idat!.body : 0;
  const limit = location.method ? l.idat!.end : file.length;
  return location.extents.map(([, offset, length]) => {
    const start = from + location.base + offset;
    const end = length ? start + length : limit;
    if (start > end || end > limit) throw fail();
    return [start, end];
  });
}

/**
 * The bytes of these items set to zero in `work`. Refused when they are not
 * inside an mdat or idat box, or when a picture uses any of them.
 */
function zero(work: Uint8Array, l: Layout, ids: number[]): void {
  const where = (id: number): Location | undefined => l.iloc.entries.find((entry) => entry.id === id);
  const busy = [...l.pictures].flatMap((id) => {
    const location = where(id);
    return location ? rangesOf(work, l, location) : [];
  });
  for (const id of ids) {
    const location = where(id);
    if (!location) continue;
    for (const [start, end] of rangesOf(work, l, location)) {
      const inside = location.method || l.top.some((box) => box.type === 'mdat' && start >= box.body && end <= box.end);
      if (!inside || busy.some(([s, e]) => start < e && s < end)) throw damaged('keeps its metadata where the picture is, and cannot be changed safely');
      work.fill(0, start, end);
    }
  }
}

// ---- writing boxes -------------------------------------------------------

class Writer {
  bytes: number[] = [];
  number(value: number, size: number): this {
    for (let i = size - 1; i >= 0; i--) this.bytes.push(Math.floor(value / 2 ** (8 * i)) % 256);
    return this;
  }
  text(text: string): this {
    for (const c of text) this.bytes.push(c.charCodeAt(0));
    return this;
  }
  add(bytes: Uint8Array | number[]): this {
    for (const byte of bytes) this.bytes.push(byte);
    return this;
  }
}

function box(type: string, body: ArrayLike<number>, version?: number): Uint8Array {
  const head = new Writer().number(8 + body.length + (version === undefined ? 0 : 4), 4).text(type);
  if (version !== undefined) head.number(version, 1).number(0, 3);
  const out = new Uint8Array(head.bytes.length + body.length);
  out.set(head.bytes);
  out.set(body, head.bytes.length);
  return out;
}

/** Bytes needed for a field that holds `value`: 0, 4 or 8, never less than `now`. */
const width = (value: number, now: number): number => (value === 0 ? now : value < 2 ** 32 ? Math.max(now, 4) : 8);

function writeIloc(l: Layout, entries: Location[]): Uint8Array {
  const { version } = l.iloc;
  let sizes = l.iloc.sizes;
  const nibble = (shift: number): number => (sizes >> shift) & 15;
  let [offset, length, base] = [nibble(12), nibble(8), nibble(4)];
  for (const entry of entries) {
    base = width(entry.base, base);
    for (const [, o, n] of entry.extents) {
      offset = width(o, offset);
      length = width(n, length);
    }
  }
  sizes = (offset << 12) | (length << 8) | (base << 4) | (sizes & 15);
  const ids = version < 2 ? 2 : 4;
  if (entries.some((entry) => entry.id >= 2 ** (8 * ids))) throw new MetadataError('too-large', 'This HEIC or AVIF file has too many items to add one.');
  const w = new Writer().number(sizes, 2).number(entries.length, version < 2 ? 2 : 4);
  for (const entry of entries) {
    w.number(entry.id, ids);
    if (version) w.number(entry.method, 2);
    w.number(entry.reference, 2).number(entry.base, base).number(entry.extents.length, 2);
    for (const [index, o, n] of entry.extents) {
      if (version) w.number(index, sizes & 15);
      w.number(o, offset).number(n, length);
    }
  }
  return box('iloc', w.bytes, version);
}

function writeIinf(file: Uint8Array, l: Layout, keep: Set<number>, added: Uint8Array[]): Uint8Array {
  const entries = l.iinf.entries.filter(([id]) => keep.has(id));
  const count = entries.length + added.length;
  const version = l.iinf.version || (count > 0xffff ? 1 : 0);
  const w = new Writer().number(count, version ? 4 : 2);
  for (const [, entry] of entries) w.add(file.subarray(entry.start, entry.end));
  for (const entry of added) w.add(entry);
  return box('iinf', w.bytes, version);
}

function writeIref(links: Layout['iref']['links'], version: number): Uint8Array {
  const wide = version || links.some(([, from, to]) => from > 0xffff || to.some((id) => id > 0xffff)) ? 4 : 2;
  const w = new Writer();
  for (const [type, from, to] of links) {
    const link = new Writer().number(from, wide).number(to.length, 2);
    for (const id of to) link.number(id, wide);
    w.add(box(type, link.bytes));
  }
  return box('iref', w.bytes, wide === 4 ? 1 : 0);
}

/** The meta box with new iinf, iloc and iref, the other boxes copied from `work`. */
function writeMeta(work: Uint8Array, l: Layout, iinf: Uint8Array, iloc: Uint8Array, iref: Uint8Array | null): Uint8Array {
  const parts: Uint8Array[] = [];
  let hadIref = false;
  for (const child of l.children) {
    if (child.type === 'iinf') parts.push(iinf);
    else if (child.type === 'iloc') parts.push(iloc);
    else if (child.type === 'iref') {
      hadIref = true;
      if (iref) parts.push(iref);
    } else parts.push(work.subarray(child.start, child.end));
  }
  if (!hadIref && iref) parts.push(iref);
  const body = new Writer().add(work.subarray(l.meta.body, l.meta.body + 4));
  for (const part of parts) body.add(part);
  return box('meta', body.bytes);
}

const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** A free box of exactly `size` bytes, size at least 8. */
const free = (size: number): Uint8Array => {
  const out = new Uint8Array(size);
  out.set(box('free', []).subarray(0, 8));
  new DataView(out.buffer).setUint32(0, size);
  return out;
};

/** Without the items in `drop`; the rest of iref keeps its links to what stays. */
function linksWithout(l: Layout, drop: Set<number>): Layout['iref']['links'] {
  return l.iref.links
    .filter(([, from]) => !drop.has(from))
    .map(([type, from, to]): [string, number, number[]] => [type, from, to.filter((id) => !drop.has(id))])
    .filter(([, , to]) => to.length);
}

// ---- reading -------------------------------------------------------------

/** The TIFF part of an EXIF item: four bytes say how far it is from their end. */
function tiffOf(data: Uint8Array): Uint8Array {
  if (data.length < 4) throw fail();
  const skip = 4 + data[0] * 2 ** 24 + ((data[1] << 16) | (data[2] << 8) | data[3]);
  if (skip > data.length) throw fail();
  return data.subarray(skip);
}

/** EXIF (as TIFF) and XMP of the picture. */
export function heifBlocks(file: Uint8Array): { exif?: Uint8Array; xmp?: Uint8Array } {
  const l = layout(file);
  return {
    exif: l.exif.length ? tiffOf(l.heif.data(l.exif[0])) : undefined,
    xmp: l.xmp.length ? l.heif.data(l.xmp[0]) : undefined,
  };
}

export function readHeifFields(file: Uint8Array): MetadataValues {
  const blocks = heifBlocks(file);
  const safe = (read: (block: Uint8Array) => MetadataValues, block: Uint8Array | undefined): MetadataValues => {
    try {
      return block ? read(block) : {};
    } catch {
      return {};
    }
  };
  return { ...safe(readXmp, blocks.xmp), ...safe(readExif, blocks.exif) };
}

/** What stripping removes, in the order it is stored: [item id or top-level box, its bytes]. */
export function heifMetadata(file: Uint8Array): { items: [id: number, type: 'exif' | 'xmp', data: Uint8Array][]; boxes: [name: string, c2pa: boolean, size: number][] } {
  const l = layout(file);
  return {
    items: l.removable.map((id) => [id, l.heif.items.get(id)!.type === 'Exif' ? 'exif' : 'xmp', l.heif.data(id)]),
    boxes: l.top.filter((b) => !KEEP.has(b.type)).map((b) => [b.type, isC2pa(file, b), b.end - b.body]),
  };
}

export const hasHeifCredentials = (file: Uint8Array): boolean => {
  try {
    return boxes(file, 0, file.length).some((b) => isC2pa(file, b));
  } catch {
    return false;
  }
};

// ---- stripping -------------------------------------------------------------

export function stripHeif(file: Uint8Array): Uint8Array {
  const l = layout(file);
  const loose = l.top.filter((b) => !KEEP.has(b.type));
  if (!l.removable.length && !loose.length) return file;
  const work = file.slice();
  for (const b of loose) {
    work.set(free(8).subarray(4, 8), b.start + 4);
    work.fill(0, b.body, b.end);
  }
  if (!l.removable.length) return work;
  zero(work, l, l.removable);
  const drop = new Set(l.removable);
  // Picture data stored inside the meta box by absolute offset would move.
  for (const entry of l.iloc.entries) {
    if (drop.has(entry.id) || entry.method) continue;
    if (rangesOf(file, l, entry).some(([start, end]) => start < l.meta.end && end > l.meta.start)) throw damaged('keeps picture data inside its meta box');
  }
  const keep = new Set([...l.heif.items.keys()].filter((id) => !drop.has(id)));
  const links = linksWithout(l, drop);
  const meta = writeMeta(
    work,
    l,
    writeIinf(work, l, keep, []),
    writeIloc(l, l.iloc.entries.filter((entry) => !drop.has(entry.id))),
    links.length ? writeIref(links, l.iref.version) : null,
  );
  const gap = l.meta.end - l.meta.start - meta.length;
  if (gap < 8) throw damaged('cannot be rewritten in place');
  // The free box goes inside the meta box, after everything else in it, so the meta box keeps its size.
  const sized = concat([meta, free(gap)]);
  new DataView(sized.buffer).setUint32(0, sized.length);
  return concat([work.subarray(0, l.meta.start), sized, work.subarray(l.meta.end)]);
}

// ---- editing ---------------------------------------------------------------

const same = (a: Uint8Array | undefined | null, b: Uint8Array | undefined | null): boolean =>
  a === b || (!!a && !!b && a.length === b.length && a.every((byte, i) => byte === b[i]));

/**
 * Apply a checked edit. Orientation is refused by the caller.
 * @returns the new file; the same array when nothing changes
 */
export function editHeif(file: Uint8Array, checked: MetadataEdit): Uint8Array {
  const l = layout(file);
  if (l.exif.length > 1 || l.xmp.length > 1) throw damaged('has more than one EXIF or XMP block for the picture; an edit would leave the old values in the others');
  const oldExif = l.exif.length ? tiffOf(l.heif.data(l.exif[0])) : undefined;
  const oldXmp = l.xmp.length ? l.heif.data(l.xmp[0]) : undefined;
  const exif = editExif(oldExif, checked);
  const xmp = oldXmp && editXmp(oldXmp, checked);
  // A block written again with the same values stays as it was: an edit that changes nothing changes no byte.
  const values = (read: (block: Uint8Array) => MetadataValues, block: Uint8Array | null | undefined): string => {
    try {
      return block ? JSON.stringify(read(block)) : '';
    } catch {
      return '?';
    }
  };
  const exifChanged = !same(exif ?? undefined, oldExif) && values(readExif, exif) !== values(readExif, oldExif);
  const xmpChanged = !!oldXmp && !same(xmp, oldXmp) && values(readXmp, xmp) !== values(readXmp, oldXmp);
  if (!exifChanged && !xmpChanged) return file;

  const last = l.top[l.top.length - 1];
  if (last.open) throw damaged('ends in a box without a size, so nothing can be added after it');

  const work = file.slice();
  const drop = new Set<number>();
  const rewritten: number[] = [];
  if (exifChanged && oldExif) {
    if (exif) rewritten.push(l.exif[0]);
    else drop.add(l.exif[0]);
  }
  if (xmpChanged) rewritten.push(l.xmp[0]);
  zero(work, l, [...drop, ...rewritten]);

  // New bytes, in the order they go into the new mdat box.
  const payloads: [id: number, data: Uint8Array][] = [];
  const added: Uint8Array[] = [];
  let links = linksWithout(l, drop);
  let entries = l.iloc.entries.filter((entry) => !drop.has(entry.id));
  if (exifChanged && exif) {
    const data = concat([new Uint8Array(4), exif]);
    let id = l.exif[0];
    if (id === undefined) {
      id = Math.max(0, ...l.heif.items.keys()) + 1;
      const wide = id > 0xffff;
      added.push(box('infe', new Writer().number(id, wide ? 4 : 2).number(0, 2).text('Exif').number(0, 1).bytes, wide ? 3 : 2));
      links = [...links, ['cdsc', id, [l.heif.primary]]];
      entries = [...entries, { id, method: 0, reference: 0, base: 0, extents: [[0, 0, 0]] }];
    }
    payloads.push([id, data]);
  }
  if (xmpChanged && xmp) payloads.push([l.xmp[0], xmp]);
  const moved = new Set(payloads.map(([id]) => id));

  const keep = new Set([...l.heif.items.keys(), ...payloads.map(([id]) => id)].filter((id) => !drop.has(id)));
  const iinf = writeIinf(work, l, keep, added);
  const iref = links.length ? writeIref(links, l.iref.version) : null;
  // The size of iloc depends on the offsets it holds, which depend on its size: settle it in a few rounds.
  let meta: Uint8Array = new Uint8Array(0);
  for (let round = 0, delta = 0; round < 4; round++) {
    const tail = file.length + delta;
    let at = tail + 8;
    const located = entries.map((entry): Location => {
      if (moved.has(entry.id)) {
        const data = payloads.find(([id]) => id === entry.id)![1];
        const place: Location = { ...entry, method: 0, base: 0, extents: [[0, at, data.length]] };
        at += data.length;
        return place;
      }
      if (entry.method || !delta) return entry;
      const ranges = rangesOf(file, l, entry);
      if (ranges.every(([start]) => start < l.meta.start)) return entry;
      if (!ranges.every(([start]) => start >= l.meta.end)) throw damaged('keeps picture data inside its meta box');
      const sizes = l.iloc.sizes;
      return (sizes >> 12) & 15
        ? { ...entry, extents: entry.extents.map(([index, offset, length]): [number, number, number] => [index, offset + delta, length]) }
        : { ...entry, base: entry.base + delta };
    });
    meta = writeMeta(work, l, iinf, writeIloc(l, located), iref);
    const next = meta.length - (l.meta.end - l.meta.start);
    if (next === delta) break;
    if (round === 3) throw damaged('cannot be rewritten');
    delta = next;
  }
  let delta = meta.length - (l.meta.end - l.meta.start);
  if (delta < 0) {
    if (delta > -8) throw damaged('cannot be rewritten in place');
    meta = concat([meta, free(-delta)]);
    new DataView(meta.buffer).setUint32(0, meta.length);
    delta = 0;
  }
  if (delta && l.top.some((b) => b.type === 'moov')) throw damaged('has a movie box (moov) whose offsets would no longer be right');
  const parts = [work.subarray(0, l.meta.start), meta, work.subarray(l.meta.end)];
  if (payloads.length) {
    parts.push(box('mdat', concat(payloads.map(([, data]) => data))));
  }
  return concat(parts);
}
