// The container of HEIC and AVIF files: ISO/IEC 14496-12 (boxes) and
// ISO/IEC 23008-12 (still images as items of a `meta` box). Shared by the
// HEIC decoder of image-recode, which needs the items and their properties,
// and the metadata code here, which also needs where each part is stored.
// Written from the standards. Every read is checked against the end of the
// file, so a damaged or cut file ends in the caller's error, never in a wrong
// picture.

import { brandsOf, text } from './heif-brands.ts';

/** Makes the error for a damaged or cut file; set by each call of parseHeif, which comes first. */
let fail: () => Error;

/** A reader that moves forward and refuses to leave its part of the file. */
export class Reader {
  bytes: Uint8Array;
  at: number;
  end: number;
  constructor(bytes: Uint8Array, at = 0, end = bytes.length) {
    this.bytes = bytes;
    this.at = at;
    this.end = end;
  }
  /** A whole number of `size` bytes, most significant first; nothing for size 0. */
  number(size: number): number {
    if (this.at + size > this.end) throw fail();
    let value = 0;
    for (let i = 0; i < size; i++) value = value * 256 + this.bytes[this.at++];
    return value;
  }
  text(length: number): string {
    if (this.at + length > this.end) throw fail();
    this.at += length;
    return text(this.bytes, this.at - length, length);
  }
  /** Text up to a zero byte. */
  line(): string {
    const from = this.at;
    while (this.number(1));
    return text(this.bytes, from, this.at - 1 - from);
  }
  /** The next box: its type and a reader of its content. Nothing at the end. */
  box(): [string, Reader] | undefined {
    if (this.at >= this.end) return undefined;
    const from = this.at;
    let size = this.number(4);
    const type = this.text(4);
    if (size === 1) size = this.number(8);
    else if (!size) size = this.end - from;
    if (size < this.at - from || from + size > this.end) throw fail();
    const content = new Reader(this.bytes, this.at, from + size);
    this.at = from + size;
    return [type, content];
  }
  /** Version and flags of a full box. */
  full(): [version: number, flags: number] {
    const version = this.number(1);
    return [version, this.number(3)];
  }
}

export interface HeifItem {
  /** Four characters: 'hvc1', 'av01', 'grid', 'Exif', 'mime' and so on. */
  type: string;
  /** Content type of a 'mime' item, such as 'application/rdf+xml'. */
  mime: string;
}

export interface HeifProperty {
  type: string;
  data: Uint8Array;
}

/** Where the bytes of an item are: 0 the file, 1 the idat box; base offset; extents as offset and length. */
export type HeifPlace = [method: number, base: number, extents: [number, number][]];

export interface Heif {
  /** Major and compatible brands of the file. */
  brands: string[];
  /** Id of the item that is the picture. */
  primary: number;
  items: Map<number, HeifItem>;
  /** Ids the item points at with a reference of this type ('dimg': its tiles, 'cdsc': what it describes). */
  references(from: number, type: string): number[];
  /** Properties of an item in the order they apply. */
  properties(id: number): HeifProperty[];
  /** The bytes of an item. */
  data(id: number): Uint8Array;
  /** Where the bytes of each item are. */
  places: Map<number, HeifPlace>;
}

/**
 * @param fail makes the error for a damaged or cut file
 */
export function parseHeif(file: Uint8Array, onFail: () => Error): Heif {
  fail = onFail;
  const items = new Map<number, HeifItem>();
  const places = new Map<number, HeifPlace>();
  const links: [string, number, number[]][] = [];
  const store: HeifProperty[] = [];
  const uses = new Map<number, number[]>();
  let brands: string[] | undefined;
  let primary = 0;
  let idat: Reader | undefined;
  let seen = false;

  const whole = new Reader(file);
  for (let box = whole.box(); box; box = whole.box()) {
    const [type, content] = box;
    if (type === 'ftyp') brands = brandsOf(file.subarray(0, content.end));
    if (type !== 'meta' || seen) continue;
    seen = true;
    content.full();
    for (let inner = content.box(); inner; inner = content.box()) {
      const [name, r] = inner;
      if (name === 'idat') idat = r;
      else if (name === 'pitm') primary = r.number(r.full()[0] ? 4 : 2);
      else if (name === 'iinf') {
        r.number(r.full()[0] ? 4 : 2);
        for (let entry = r.box(); entry; entry = r.box()) {
          const e = entry[1];
          const [version] = e.full();
          if (entry[0] !== 'infe' || version < 2) continue;
          const id = e.number(version > 2 ? 4 : 2);
          e.number(2);
          const item = { type: e.text(4), mime: '' };
          e.line();
          if (item.type === 'mime') item.mime = e.line();
          items.set(id, item);
        }
      } else if (name === 'iloc') {
        const [version] = r.full();
        const sizes = r.number(2);
        const sizeOf = (shift: number): number => (sizes >> shift) & 15;
        for (let count = r.number(version < 2 ? 2 : 4); count > 0; count--) {
          const id = r.number(version < 2 ? 2 : 4);
          const method = version ? r.number(2) & 15 : 0;
          r.number(2);
          const base = r.number(sizeOf(4));
          const extents: [number, number][] = [];
          for (let extent = r.number(2); extent > 0; extent--) {
            if (version) r.number(sizeOf(0));
            extents.push([r.number(sizeOf(12)), r.number(sizeOf(8))]);
          }
          places.set(id, [method, base, extents]);
        }
      } else if (name === 'iref') {
        const wide = r.full()[0] ? 4 : 2;
        for (let link = r.box(); link; link = r.box()) {
          const l = link[1];
          const from = l.number(wide);
          const to: number[] = [];
          for (let count = l.number(2); count > 0; count--) to.push(l.number(wide));
          links.push([link[0], from, to]);
        }
      } else if (name === 'iprp') {
        for (let part = r.box(); part; part = r.box()) {
          const p = part[1];
          if (part[0] === 'ipco') {
            for (let property = p.box(); property; property = p.box()) {
              store.push({ type: property[0], data: file.subarray(property[1].at, property[1].end) });
            }
          } else if (part[0] === 'ipma') {
            const [version, flags] = p.full();
            for (let count = p.number(4); count > 0; count--) {
              const id = p.number(version ? 4 : 2);
              const list: number[] = [];
              // The top bit says whether a reader must understand the property; the rest is its number, from 1.
              // Number 0 means no property (ISO/IEC 23008-12, 9.3.3); Samsung phones write it.
              for (let n = p.number(1); n > 0; n--) {
                const index = flags & 1 ? p.number(2) & 0x7fff : p.number(1) & 0x7f;
                if (index) list.push(index);
              }
              uses.set(id, list);
            }
          }
        }
      }
    }
  }
  if (!brands || !seen || !items.has(primary)) throw fail();

  return {
    brands,
    primary,
    items,
    places,
    references: (from, type) => links.filter((link) => link[0] === type && link[1] === from).flatMap((link) => link[2]),
    properties: (id) =>
      (uses.get(id) ?? []).map((index) => {
        if (!store[index - 1]) throw fail();
        return store[index - 1];
      }),
    data(id) {
      const place = places.get(id);
      if (!place || place[0] > 1 || (place[0] && !idat)) throw fail();
      const [inBox, base, extents] = place;
      const from = inBox ? idat!.at : 0;
      const limit = inBox ? idat!.end : file.length;
      const parts = extents.map(([offset, length]) => {
        const start = from + base + offset;
        // A length of zero means "to the end", which only a single extent may say.
        const end = length ? start + length : limit;
        if (start > end || end > limit || (!length && extents.length > 1)) throw fail();
        return file.subarray(start, end);
      });
      if (parts.length === 1) return parts[0];
      const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
      let at = 0;
      for (const part of parts) {
        whole.set(part, at);
        at += part.length;
      }
      return whole;
    },
  };
}
