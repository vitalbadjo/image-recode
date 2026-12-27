// HEIF files put together box by box (ISO/IEC 14496-12, ISO/IEC 23008-12),
// so that the reader is tested on files whose every byte the test chose.

const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));
const concat = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(Buffer.concat(parts));
const u = (value: number, size: number): Uint8Array => {
  const out = new Uint8Array(size);
  for (let i = size - 1; i >= 0; i--, value = Math.floor(value / 256)) out[i] = value & 255;
  return out;
};
export const box = (type: string, ...content: Uint8Array[]): Uint8Array => {
  const body = concat(...content);
  return concat(u(8 + body.length, 4), ascii(type), body);
};
const full = (type: string, version: number, flags: number, ...content: Uint8Array[]): Uint8Array =>
  box(type, u(version, 1), u(flags, 3), ...content);

export interface Item {
  id: number;
  type: string;
  /** Bytes of the item; put in the mdat box unless `inIdat`. */
  data: Uint8Array;
  inIdat?: boolean;
  /** Split the bytes into this many extents. */
  extents?: number;
  mime?: string;
  /** Properties, as boxes. */
  properties?: Uint8Array[];
  /** Property numbers 0 ("no property") written before the real ones. */
  blanks?: number;
}

export interface Build {
  brands?: string[];
  primary: number;
  items: Item[];
  /** [type, from, to...]. */
  references?: [string, number, ...number[]][];
  /** Offsets are 8 bytes wide, the iloc version is 1. */
  wide?: boolean;
}

export const ispe = (width: number, height: number): Uint8Array => full('ispe', 0, 0, u(width, 4), u(height, 4));
export const irot = (turns: number): Uint8Array => box('irot', u(turns, 1));
export const imir = (axis: number): Uint8Array => box('imir', u(axis, 1));

/** EXIF as an item stores it: four bytes of offset to the TIFF header, then whatever comes before it. */
export const exifItem = (tiff: Uint8Array, prefix: Uint8Array = new Uint8Array()): Uint8Array => concat(u(prefix.length, 4), prefix, tiff);

export function buildHeif({ brands = ['heic', 'mif1', 'heic'], primary, items, references = [], wide = false }: Build): Uint8Array {
  const ftyp = box('ftyp', ascii(brands[0]), u(0, 4), ...brands.slice(1).map(ascii));
  const hdlr = full('hdlr', 0, 0, u(0, 4), ascii('pict'), u(0, 12), u(0, 1));
  const pitm = full('pitm', 0, 0, u(primary, 2));
  const iinf = full(
    'iinf',
    0,
    0,
    u(items.length, 2),
    ...items.map((item) =>
      full('infe', 2, 0, u(item.id, 2), u(0, 2), ascii(item.type), ascii('\0'), item.mime ? ascii(item.mime + '\0') : new Uint8Array()),
    ),
  );
  const iref = full('iref', 0, 0, ...references.map(([type, from, ...to]) => box(type, u(from, 2), u(to.length, 2), ...to.map((id) => u(id, 2)))));
  const store: Uint8Array[] = [];
  const associations = items.map((item) => {
    const numbers = (item.properties ?? []).map((property) => {
      store.push(property);
      return store.length;
    });
    const all = [...new Array<number>(item.blanks ?? 0).fill(0), ...numbers];
    return concat(u(item.id, 2), u(all.length, 1), ...all.map((n) => u(n, 1)));
  });
  const iprp = box('iprp', box('ipco', ...store), full('ipma', 0, 0, u(items.length, 4), ...associations));
  const idatBytes = concat(...items.filter((item) => item.inIdat).map((item) => item.data));
  const idat = idatBytes.length ? box('idat', idatBytes) : new Uint8Array();
  const size = wide ? 8 : 4;
  /** iloc with offsets in the file (mdat) or in idat; filled in twice, once to learn the size of meta. */
  const iloc = (mdatStart: number): Uint8Array => {
    let inFile = mdatStart + 8;
    let inIdat = 0;
    const entries = items.map((item) => {
      const count = item.extents ?? 1;
      const parts: [number, number][] = [];
      const step = Math.ceil(item.data.length / count);
      for (let at = 0, n = 0; n < count; n++, at += step) parts.push([at, Math.min(step, item.data.length - at)]);
      const base = item.inIdat ? inIdat : inFile;
      if (item.inIdat) inIdat += item.data.length;
      else inFile += item.data.length;
      return concat(
        u(item.id, 2),
        u(item.inIdat ? 1 : 0, 2),
        u(0, 2),
        u(base, size),
        u(parts.length, 2),
        ...parts.map(([offset, length]) => concat(u(offset, size), u(length, size))),
      );
    });
    return full('iloc', 1, 0, u((size << 12) | (size << 8) | (size << 4), 2), u(items.length, 2), ...entries);
  };
  const meta = (mdatStart: number): Uint8Array => full('meta', 0, 0, hdlr, pitm, iloc(mdatStart), iinf, iref, iprp, idat);
  const start = ftyp.length + meta(0).length;
  const mdat = box('mdat', ...items.filter((item) => !item.inIdat).map((item) => item.data));
  return concat(ftyp, meta(start), mdat);
}
