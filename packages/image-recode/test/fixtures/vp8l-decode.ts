// A small WebP lossless (VP8L) decoder for the tests, written from RFC 9649,
// section 3. It reads what the encoder under test writes: the colour indexing
// transform, a colour cache, one prefix code group. Slow and plain on purpose.

const ORDER = [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

// (xi, yi) pairs of the short distance codes, as in the RFC.
const MAP = [
  [0, 1], [1, 0], [1, 1], [-1, 1], [0, 2], [2, 0], [1, 2], [-1, 2], [2, 1], [-2, 1], [2, 2], [-2, 2], [0, 3], [3, 0], [1, 3], [-1, 3],
  [3, 1], [-3, 1], [2, 3], [-2, 3], [3, 2], [-3, 2], [0, 4], [4, 0], [1, 4], [-1, 4], [4, 1], [-4, 1], [3, 3], [-3, 3], [2, 4], [-2, 4],
  [4, 2], [-4, 2], [0, 5], [3, 4], [-3, 4], [4, 3], [-4, 3], [5, 0], [1, 5], [-1, 5], [5, 1], [-5, 1], [2, 5], [-2, 5], [5, 2], [-5, 2],
  [4, 4], [-4, 4], [3, 5], [-3, 5], [5, 3], [-5, 3], [0, 6], [6, 0], [1, 6], [-1, 6], [6, 1], [-6, 1], [2, 6], [-2, 6], [6, 2], [-6, 2],
  [4, 5], [-4, 5], [5, 4], [-5, 4], [3, 6], [-3, 6], [6, 3], [-6, 3], [0, 7], [7, 0], [1, 7], [-1, 7], [5, 5], [-5, 5], [7, 1], [-7, 1],
  [4, 6], [-4, 6], [6, 4], [-6, 4], [2, 7], [-2, 7], [7, 2], [-7, 2], [3, 7], [-3, 7], [7, 3], [-7, 3], [5, 6], [-5, 6], [6, 5], [-6, 5],
  [8, 0], [4, 7], [-4, 7], [7, 4], [-7, 4], [8, 1], [8, 2], [6, 6], [-6, 6], [8, 3], [5, 7], [-5, 7], [7, 5], [-7, 5], [8, 4], [6, 7],
  [-6, 7], [7, 6], [-7, 6], [8, 5], [7, 7], [-7, 7], [8, 6], [8, 7],
];

class Bits {
  private at = 0;
  private readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  read(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++, this.at++) {
      if (this.at >> 3 >= this.bytes.length) throw new Error('VP8L data ends early');
      v |= ((this.bytes[this.at >> 3] >> (this.at & 7)) & 1) << i;
    }
    return v >>> 0;
  }
}

/** A prefix code as a map from (length, code) to symbol. */
class Code {
  private readonly map = new Map<number, number>();
  private readonly only: number;
  constructor(lengths: number[]) {
    const used = lengths.map((l, s) => [l, s]).filter(([l]) => l > 0);
    this.only = used.length === 1 ? used[0][1] : -1;
    let code = 0;
    for (let len = 1; len <= 15; len++) {
      for (let s = 0; s < lengths.length; s++) {
        if (lengths[s] !== len) continue;
        this.map.set((len << 16) | code, s);
        code++;
      }
      code <<= 1;
    }
  }
  read(bits: Bits): number {
    if (this.only >= 0) return this.only;
    let code = 0;
    for (let len = 1; len <= 15; len++) {
      code = (code << 1) | bits.read(1);
      const s = this.map.get((len << 16) | code);
      if (s !== undefined) return s;
    }
    throw new Error('bad prefix code');
  }
}

function readCode(bits: Bits, size: number): Code {
  const lengths = new Array<number>(size).fill(0);
  if (bits.read(1)) {
    const count = bits.read(1) + 1;
    const first = bits.read(1);
    lengths[bits.read(first ? 8 : 1)] = 1;
    if (count === 2) lengths[bits.read(8)] = 1;
    return new Code(lengths);
  }
  const lengthLengths = new Array<number>(19).fill(0);
  const n = bits.read(4) + 4;
  for (let i = 0; i < n; i++) lengthLengths[ORDER[i]] = bits.read(3);
  const lengthCode = new Code(lengthLengths);
  let max = size;
  if (bits.read(1)) max = 2 + bits.read(2 + 2 * bits.read(3));
  let previous = 8;
  for (let s = 0; s < size && max-- > 0; ) {
    const c = lengthCode.read(bits);
    if (c < 16) {
      lengths[s++] = c;
      if (c) previous = c;
    } else {
      const [extra, base, value] = c === 16 ? [2, 3, previous] : c === 17 ? [3, 3, 0] : [7, 11, 0];
      const repeat = base + bits.read(extra);
      for (let i = 0; i < repeat && s < size; i++) lengths[s++] = value;
    }
  }
  return new Code(lengths);
}

const value = (bits: Bits, prefix: number): number => {
  if (prefix < 4) return prefix + 1;
  const extra = (prefix - 2) >> 1;
  return ((2 + (prefix & 1)) << extra) + bits.read(extra) + 1;
};

function readImage(bits: Bits, width: number, height: number, main: boolean): Uint32Array {
  const cacheBits = bits.read(1) ? bits.read(4) : 0;
  if (main && bits.read(1)) throw new Error('meta prefix codes are not read by this decoder');
  const green = readCode(bits, 280 + (cacheBits ? 1 << cacheBits : 0));
  const red = readCode(bits, 256);
  const blue = readCode(bits, 256);
  const alpha = readCode(bits, 256);
  const distance = readCode(bits, 40);
  const out = new Uint32Array(width * height);
  const cache = new Uint32Array(cacheBits ? 1 << cacheBits : 0);
  const remember = (v: number): void => {
    if (cacheBits) cache[Math.imul(0x1e35a7bd, v) >>> (32 - cacheBits)] = v;
  };
  for (let at = 0; at < out.length; ) {
    const g = green.read(bits);
    if (g < 256) {
      const r = red.read(bits);
      const b = blue.read(bits);
      const a = alpha.read(bits);
      out[at] = ((a << 24) | (r << 16) | (g << 8) | b) >>> 0;
      remember(out[at++]);
    } else if (g < 280) {
      const length = value(bits, g - 256);
      const code = value(bits, distance.read(bits));
      let d: number;
      if (code > 120) d = code - 120;
      else {
        const [xi, yi] = MAP[code - 1];
        d = Math.max(1, xi + yi * width);
      }
      if (d > at || at + length > out.length) throw new Error('bad backward reference');
      for (let i = 0; i < length; i++, at++) {
        out[at] = out[at - d];
        remember(out[at]);
      }
    } else {
      out[at] = cache[g - 280];
      remember(out[at++]);
    }
  }
  return out;
}

/** Decode a VP8L bitstream (the payload of a 'VP8L' chunk) to ARGB words. */
export function decodeVp8l(data: Uint8Array): { width: number; height: number; argb: Uint32Array } {
  const bits = new Bits(data);
  if (bits.read(8) !== 0x2f) throw new Error('no VP8L signature');
  const width = bits.read(14) + 1;
  const height = bits.read(14) + 1;
  bits.read(1);
  if (bits.read(3) !== 0) throw new Error('unknown VP8L version');
  let table: Uint32Array | null = null;
  let packedWidth = width;
  let widthBits = 0;
  while (bits.read(1)) {
    const type = bits.read(2);
    if (type !== 3 || table) throw new Error(`transform ${type} is not read by this decoder`);
    const size = bits.read(8) + 1;
    table = readImage(bits, size, 1, false);
    for (let i = 1; i < size; i++) {
      const a = table[i];
      const p = table[i - 1];
      table[i] = (((((a >>> 24) + (p >>> 24)) & 255) << 24) | ((((a >>> 16) + (p >>> 16)) & 255) << 16) | ((((a >>> 8) + (p >>> 8)) & 255) << 8) | ((a + p) & 255)) >>> 0;
    }
    widthBits = size <= 2 ? 3 : size <= 4 ? 2 : size <= 16 ? 1 : 0;
    packedWidth = Math.ceil(width / (1 << widthBits));
  }
  const image = readImage(bits, packedWidth, height, true);
  if (!table) return { width, height, argb: image };
  const argb = new Uint32Array(width * height);
  const per = 1 << widthBits;
  const indexBits = 8 >> widthBits;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const packed = (image[y * packedWidth + (x >> widthBits)] >>> 8) & 255;
      const index = (packed >> ((x & (per - 1)) * indexBits)) & ((1 << indexBits) - 1);
      argb[y * width + x] = index < table.length ? table[index] : 0;
    }
  }
  return { width, height, argb };
}

export interface AnimFrame {
  x: number;
  y: number;
  width: number;
  height: number;
  duration: number;
  blend: boolean;
  dispose: boolean;
  /** Chunk tags inside the frame, e.g. ['VP8L'] or ['ALPH', 'VP8 ']. */
  tags: string[];
  /** The VP8L payload, if the frame is lossless. */
  vp8l: Uint8Array | null;
}

/** Read the chunks of an animated WebP. */
export function readAnimatedWebp(file: Uint8Array): { width: number; height: number; flags: number; loops: number; frames: AnimFrame[] } {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const tag = (at: number): string => String.fromCharCode(...file.subarray(at, at + 4));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WEBP') throw new Error('not WebP');
  if (view.getUint32(4, true) !== file.length - 8) throw new Error('RIFF size is wrong');
  const u24 = (at: number): number => file[at] | (file[at + 1] << 8) | (file[at + 2] << 16);
  let width = 0;
  let height = 0;
  let flags = 0;
  let loops = -1;
  const frames: AnimFrame[] = [];
  for (let at = 12; at < file.length; ) {
    const name = tag(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (name === 'VP8X') {
      flags = file[body];
      width = u24(body + 4) + 1;
      height = u24(body + 7) + 1;
    } else if (name === 'ANIM') {
      loops = view.getUint16(body + 4, true);
    } else if (name === 'ANMF') {
      const tags: string[] = [];
      let vp8l: Uint8Array | null = null;
      for (let p = body + 16; p < body + size; ) {
        const t = tag(p);
        const s = view.getUint32(p + 4, true);
        tags.push(t);
        if (t === 'VP8L') vp8l = file.subarray(p + 8, p + 8 + s);
        p += 8 + s + (s & 1);
      }
      frames.push({ x: u24(body) * 2, y: u24(body + 3) * 2, width: u24(body + 6) + 1, height: u24(body + 9) + 1, duration: u24(body + 12), blend: (file[body + 15] & 2) === 0, dispose: (file[body + 15] & 1) === 1, tags, vp8l });
    }
    at = body + size + (size & 1);
  }
  return { width, height, flags, loops, frames };
}
