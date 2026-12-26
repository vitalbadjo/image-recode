// The AVIF file around one AV1 picture (AV1 Image File Format, on HEIF,
// ISO/IEC 23008-12, and the ISO base media file format, ISO/IEC 14496-12):
// ftyp, then meta with one 'av01' item and its properties, then mdat.

export interface Picture {
  /** The item data: a sequence header OBU, then the frame OBU. */
  obus: Uint8Array;
  width: number;
  height: number;
  /** seq_level_idx of the sequence header. */
  level: number;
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

export function packAvif(picture: Picture): Uint8Array {
  const { obus, width, height, level } = picture;
  // MA1B, the baseline profile, covers 8 and 10 bits, 4:2:0, up to level 5.1.
  const brands = ['avif', 'mif1', 'miaf', ...(level <= 13 ? ['MA1B'] : [])];
  const ftyp = box('ftyp', ascii('avif'), u32(0), ...brands.map(ascii));
  const properties = box(
    'ipco',
    full('ispe', 0, 0, u32(width), u32(height)),
    // av1C (AV1 in ISOBMFF, 2.3): profile 0, the level, tier 0, 8 bits, 4:2:0 with the position unknown, no OBUs.
    box('av1C', [0x81, level & 31, 0b0000_1100, 0]),
    full('pixi', 0, 0, [3, 8, 8, 8]),
    // nclx: BT.709 primaries, sRGB transfer, BT.601 matrix, full range; as in the sequence header.
    box('colr', ascii('nclx'), u16(1), u16(13), u16(6), [0x80]),
  );
  // Item 1 has the properties 1..4; av1C (2) is essential.
  const ipma = full('ipma', 0, 0, u32(1), u16(1), [4, 1, 0x80 | 2, 3, 4]);
  const meta = (offset: number): number[] =>
    full(
      'meta',
      0,
      0,
      full('hdlr', 0, 0, u32(0), ascii('pict'), u32(0), u32(0), u32(0), [0]),
      full('pitm', 0, 0, u16(1)),
      // iloc version 0: 4-byte offsets and lengths, no base offset; one extent in the file.
      full('iloc', 0, 0, [0x44, 0x00], u16(1), u16(1), u16(0), u16(1), u32(offset), u32(obus.length)),
      full('iinf', 0, 0, u16(1), full('infe', 2, 0, u16(1), u16(0), ascii('av01'), [0])),
      box('iprp', properties, ipma),
    );
  // The offset of the data depends on the size of meta, which does not depend on the offset.
  const head = ftyp.length + meta(0).length + 8;
  const out = new Uint8Array(head + obus.length);
  out.set([...ftyp, ...meta(head), ...u32(8 + obus.length), ...ascii('mdat')]);
  out.set(obus, head);
  return out;
}
