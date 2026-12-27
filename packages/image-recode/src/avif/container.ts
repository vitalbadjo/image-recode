// The AVIF file around the AV1 pictures (AV1 Image File Format, on HEIF,
// ISO/IEC 23008-12, and the ISO base media file format, ISO/IEC 14496-12):
// ftyp, then meta with the items and their properties, then mdat with their
// bytes. Item 1 is the picture; then, when there are, its alpha as a picture
// of grey levels (an auxiliary image, MIAF 7.3.5), its EXIF and its XMP.

export interface Picture {
  /** The item data: a sequence header OBU, then the frame OBU. */
  obus: Uint8Array;
}

export interface AvifParts {
  color: Picture;
  /** Grey levels, 0 transparent to 255 opaque; left out for an opaque image. */
  alpha?: Picture;
  width: number;
  height: number;
  /** EXIF as TIFF bytes, without any prefix. */
  exif?: Uint8Array;
  /** The XMP packet. */
  xmp?: Uint8Array;
}

const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0));
const u16 = (n: number): number[] => [(n >>> 8) & 255, n & 255];
const u32 = (n: number): number[] => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

function box(type: string, ...parts: number[][]): number[] {
  const body = parts.flat();
  return [...u32(8 + body.length), ...ascii(type), ...body];
}
/** A FullBox: version and flags come first in the body. */
function full(type: string, version: number, flags: number, ...parts: number[][]): number[] {
  return box(type, [version, (flags >>> 16) & 255, (flags >>> 8) & 255, flags & 255], ...parts);
}

/** seq_level_idx from the sequence header OBU that starts the data: after the OBU header and size, 3 + 1 + 1 bits, then 5. */
export const levelOf = (obus: Uint8Array): number => ((obus[2]! & 7) << 2) | (obus[3]! >> 6);

/** seq_profile: the first 3 bits of the sequence header; 1 (High) for 4:4:4. */
const profileOf = (obus: Uint8Array): number => obus[2]! >> 5;

/**
 * av1C (AV1 in ISOBMFF, 2.3): the profile and level, tier 0, 8 bits, 4:2:0
 * (position unknown), 4:4:4 or grey levels, no OBUs.
 */
const av1C = (obus: Uint8Array, grey: boolean): number[] =>
  box('av1C', [0x81, (profileOf(obus) << 5) | levelOf(obus), grey ? 0b0001_1100 : profileOf(obus) ? 0 : 0b0000_1100, 0]);

export function packAvif(parts: AvifParts): Uint8Array {
  const { color, alpha, width, height, exif, xmp } = parts;
  const level = Math.max(levelOf(color.obus), alpha ? levelOf(alpha.obus) : 0);
  // MA1B, the baseline profile, covers 8 and 10 bits, 4:2:0 and grey levels, up to level 5.1 (8.9 million samples);
  // MA1A, the advanced profile, also 4:4:4 (AV1 High), up to level 6.0.
  const brands = ['avif', 'mif1', 'miaf', ...(profileOf(color.obus) ? (level <= 16 ? ['MA1A'] : []) : level <= 13 ? ['MA1B'] : [])];
  const ftyp = box('ftyp', ascii('avif'), u32(0), ...brands.map(ascii));

  // The items, in the order of their bytes in mdat.
  const items: { type: string; data: Uint8Array; mime?: string }[] = [{ type: 'av01', data: color.obus }];
  if (alpha) items.push({ type: 'av01', data: alpha.obus });
  // An Exif item starts with how far its TIFF header is from the end of those four bytes.
  if (exif) items.push({ type: 'Exif', data: new Uint8Array([0, 0, 0, 0, ...exif]) });
  if (xmp) items.push({ type: 'mime', data: xmp, mime: 'application/rdf+xml' });
  const metadata = items.slice(alpha ? 2 : 1).map((_, i) => i + (alpha ? 3 : 2));

  const properties = box(
    'ipco',
    full('ispe', 0, 0, u32(width), u32(height)),
    av1C(color.obus, false),
    full('pixi', 0, 0, [3, 8, 8, 8]),
    // nclx: BT.709 primaries, sRGB transfer, BT.601 matrix, full range; as in the sequence header.
    box('colr', ascii('nclx'), u16(1), u16(13), u16(6), [0x80]),
    ...(alpha
      ? [av1C(alpha.obus, true), full('pixi', 0, 0, [1, 8]), full('auxC', 0, 0, ascii('urn:mpeg:mpegB:cicp:systems:auxiliary:alpha'), [0])]
      : []),
  );
  // The picture has the properties 1..4, its alpha 1 (the same size) and 5..7; av1C is essential.
  const ipma = full('ipma', 0, 0, u32(alpha ? 2 : 1), u16(1), [4, 1, 0x80 | 2, 3, 4], ...(alpha ? [u16(2), [4, 1, 0x80 | 5, 6, 7]] : []));
  const references = [
    ...(alpha ? [box('auxl', u16(2), u16(1), u16(1))] : []),
    ...metadata.map((id) => box('cdsc', u16(id), u16(1), u16(1))),
  ];
  const meta = (offset: number): number[] => {
    // iloc version 0: 4-byte offsets and lengths, no base offset; one extent each, one after the other in mdat.
    const places: number[][] = [];
    let at = offset;
    items.forEach((item, i) => {
      places.push(u16(i + 1), u16(0), u16(1), u32(at), u32(item.data.length));
      at += item.data.length;
    });
    return full(
      'meta',
      0,
      0,
      full('hdlr', 0, 0, u32(0), ascii('pict'), u32(0), u32(0), u32(0), [0]),
      full('pitm', 0, 0, u16(1)),
      full('iloc', 0, 0, [0x44, 0x00], u16(items.length), ...places),
      full(
        'iinf',
        0,
        0,
        u16(items.length),
        ...items.map((item, i) =>
          full('infe', 2, 0, u16(i + 1), u16(0), ascii(item.type), [0], ...(item.mime ? [ascii(item.mime), [0, 0]] : [])),
        ),
      ),
      ...(references.length ? [full('iref', 0, 0, ...references)] : []),
      box('iprp', properties, ipma),
    );
  };
  // The offsets of the data depend on the size of meta, which does not depend on the offsets.
  const total = items.reduce((sum, item) => sum + item.data.length, 0);
  const head = ftyp.length + meta(0).length + 8;
  const out = new Uint8Array(head + total);
  out.set([...ftyp, ...meta(head), ...u32(8 + total), ...ascii('mdat')]);
  let at = head;
  for (const item of items) {
    out.set(item.data, at);
    at += item.data.length;
  }
  return out;
}
