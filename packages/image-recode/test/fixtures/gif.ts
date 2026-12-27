// Test GIFs, built here and not stored. The pixel data is written the
// simplest way LZW allows: every pixel as its own code, with a clear code
// before the code size would grow. So these files do not depend on the
// encoder under test.

export interface TestFrame {
  /** Colour indices, rows top to bottom. */
  indices: Uint8Array | number[];
  x?: number;
  y?: number;
  width: number;
  height: number;
  /** RGB triples of a local colour table. */
  palette?: number[];
  transparent?: number;
  delay?: number;
  disposal?: number;
  interlaced?: boolean;
}

export interface TestGif {
  width: number;
  height: number;
  /** RGB triples of the global colour table. */
  palette?: number[];
  /** NETSCAPE2.0 loop count; left out, the file has none. */
  loops?: number;
  frames: TestFrame[];
  /** Leave out the trailer byte. */
  noTrailer?: boolean;
}

const word = (n: number): number[] => [n & 255, (n >> 8) & 255];

function tableBits(palette: number[]): number {
  return Math.max(1, Math.ceil(Math.log2(Math.max(2, palette.length / 3))));
}

function table(palette: number[]): number[] {
  const out = palette.slice();
  while (out.length < 3 << tableBits(palette)) out.push(0);
  return out;
}

/** LZW data sub-blocks for indices, one code per pixel. */
function lzw(indices: ArrayLike<number>, colours: number): number[] {
  const min = Math.max(2, Math.ceil(Math.log2(Math.max(2, colours))));
  const clear = 1 << min;
  const size = min + 1;
  const bytes: number[] = [];
  let acc = 0;
  let bits = 0;
  const put = (code: number): void => {
    acc |= code << bits;
    bits += size;
    while (bits >= 8) {
      bytes.push(acc & 255);
      acc >>>= 8;
      bits -= 8;
    }
  };
  // The decoder adds an entry after each code but the first; the size grows when
  // the next code reaches 1 << size. Clear well before that.
  const room = (1 << size) - clear - 2;
  let since = 0;
  put(clear);
  for (let i = 0; i < indices.length; i++) {
    if (since >= room) {
      put(clear);
      since = 0;
    }
    put(indices[i]);
    since++;
  }
  put(clear + 1);
  if (bits) bytes.push(acc & 255);
  const out = [min];
  for (let i = 0; i < bytes.length; i += 255) {
    const part = bytes.slice(i, i + 255);
    out.push(part.length, ...part);
  }
  out.push(0);
  return out;
}

export function buildGif(gif: TestGif): Uint8Array<ArrayBuffer> {
  const out: number[] = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, ...word(gif.width), ...word(gif.height)];
  if (gif.palette) out.push(0x80 | 0x70 | (tableBits(gif.palette) - 1), 0, 0, ...table(gif.palette));
  else out.push(0, 0, 0);
  if (gif.loops !== undefined) out.push(0x21, 0xff, 11, ...[...'NETSCAPE2.0'].map((c) => c.charCodeAt(0)), 3, 1, ...word(gif.loops), 0);
  for (const f of gif.frames) {
    const t = f.transparent ?? -1;
    out.push(0x21, 0xf9, 4, ((f.disposal ?? 0) << 2) | (t >= 0 ? 1 : 0), ...word(f.delay ?? 10), t >= 0 ? t : 0, 0);
    const palette = f.palette ?? gif.palette ?? [0, 0, 0, 255, 255, 255];
    out.push(0x2c, ...word(f.x ?? 0), ...word(f.y ?? 0), ...word(f.width), ...word(f.height));
    out.push((f.palette ? 0x80 | (tableBits(f.palette) - 1) : 0) | (f.interlaced ? 0x40 : 0));
    if (f.palette) out.push(...table(f.palette));
    let indices: ArrayLike<number> = f.indices;
    if (f.interlaced) {
      // Rows in the order of the four passes.
      const rows: number[] = [];
      for (const [first, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) for (let y = first; y < f.height; y += step) rows.push(y);
      const re = new Uint8Array(f.width * f.height);
      rows.forEach((y, i) => re.set(Array.from(f.indices).slice(y * f.width, (y + 1) * f.width), i * f.width));
      indices = re;
    }
    out.push(...lzw(indices, palette.length / 3));
  }
  if (!gif.noTrailer) out.push(0x3b);
  return new Uint8Array(out);
}

/** A palette of `n` colours spread over the RGB cube, deterministic. */
export function spreadPalette(n: number, seed = 7): number[] {
  const out: number[] = [];
  let a = seed;
  for (let i = 0; i < n; i++) {
    a = (Math.imul(a, 1103515245) + 12345) >>> 0;
    out.push(a & 255, (a >>> 8) & 255, (a >>> 16) & 255);
  }
  return out;
}
