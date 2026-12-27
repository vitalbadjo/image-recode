// What the page needs of the AVIF encoder without the module itself: the
// quality scale, the bands a picture is cut into, and how their tiles are
// put back together. The workers do the coding (encode.ts).

/**
 * The weight of a bit against the squared error, as a share of the squared
 * AC step (in units of the picture). Measured on 11 photos at 0.03 to 0.2:
 * the files at equal SSIM are smallest between 0.05 and 0.1.
 */
const LAMBDA = 0.07;

// Quality to the AV1 quantizer index: at 50..90 the index that gives the
// luma SSIM of our WebP encoder at the same quality (median of 11 photos),
// straight lines between, 255 at 0 and 1 at 100.
const SCALE: [number, number][] = [[0, 255], [50, 141], [60, 132], [70, 124], [80, 107], [90, 65], [100, 1]];

/** Quality 0..100 to the AV1 quantizer index 255..1. */
export function qindexFor(quality: number): number {
  const q = Math.min(100, Math.max(0, quality));
  let i = 1;
  while (i < SCALE.length - 1 && SCALE[i]![0] < q) i++;
  const [q0, x0] = SCALE[i - 1]!;
  const [q1, x1] = SCALE[i]!;
  return Math.round(x0 + ((x1 - x0) * (q - q0)) / (q1 - q0));
}

export interface AvifOptions {
  quality: number;
  /** Overrides the quality, for measurements. */
  qindex?: number;
  /** Lambda as a share of the squared AC step, for measurements; LAMBDA when left out. */
  lambda?: number;
  /** The tools for screen content (SCREEN, INTRABC of encoder.c), for measurements; chosen from the picture when left out. */
  tools?: number;
  /**
   * '4:4:4': the chroma at full size (AV1 profile 1); '4:2:0': at half size
   * both ways. Left out: 4:4:4 for what looks like a screenshot, else 4:2:0.
   */
  chroma?: '4:2:0' | '4:4:4';
  /** false: every block weighs the same, for measurements; by default a block's lambda depends on its variance. */
  weights?: boolean;
}

/** log2 of x >= 1 in steps of 1/4096, in integers: the same as log2_q12( ) in encoder.c. */
function log2q12(x: number): number {
  const e = 31 - Math.clz32(x);
  const f = ((x - (1 << e)) << 12) >> e;
  return (e << 12) + f + ((((f * (4096 - f)) >> 12) * 355) >> 10);
}

/**
 * The mean over the 16x16 cells of the picture of log2(variance of luma + 20)
 * of their 8x8 blocks, as weigh( ) in encoder.c counts it for each cell: the
 * weights of the blocks are relative to it. In integers, so that every browser
 * gets the same number; past the picture its last row and column repeat.
 */
export function meanLog(data: Uint8Array | Uint8ClampedArray, width: number, height: number): number {
  const across = (2 * Math.ceil(width / 8) + 3) >> 2;
  const down = (2 * Math.ceil(height / 8) + 3) >> 2;
  const luma = (x: number, y: number): number => {
    const i = (Math.min(y, height - 1) * width + Math.min(x, width - 1)) * 4;
    return (19595 * data[i]! + 38470 * data[i + 1]! + 7471 * data[i + 2]! + 32768) >> 16;
  };
  let total = 0;
  for (let y16 = 0; y16 < down; y16++)
    for (let x16 = 0; x16 < across; x16++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        let s1 = 0;
        let s2 = 0;
        for (let i = 0; i < 8; i++)
          for (let j = 0; j < 8; j++) {
            const v = luma(x16 * 16 + (k & 1) * 8 + j, y16 * 16 + (k >> 1) * 8 + i);
            s1 += v;
            s2 += v * v;
          }
        sum += log2q12(((64 * s2 - s1 * s1) >> 12) + 20);
      }
      total += sum >> 2;
    }
  return Math.round(total / (across * down));
}

/** The flags of begin( ) in encoder.c. */
const SCREEN = 1,
  INTRABC = 2;
export const FULL_CHROMA = 4;

/**
 * Whether the picture looks drawn rather than photographed. Looked at: its
 * 8x8 blocks, every third one each way.
 * - At least 30% of them have one colour or up to 8. On screenshots, diagrams
 *   and pages with photos in them that is 49% and more; but also on smooth,
 *   dark and JPEG-saved photos, which 0.3.0 took for drawings.
 * - And either drawn edges: of the blocks whose brightness spans 64 levels or
 *   more, at least 35% have one exact colour in 16 of their 64 pixels (the
 *   ink of text and lines; a photo's edges have none), or no soft shading: at
 *   most 5% of all blocks span 4 to 23 levels, while at least 2% span 64 or
 *   more (an enlarged or re-saved screenshot keeps its flat areas and its
 *   text; a photo, dark or not, shades softly or has no strong edges at all).
 * Each block's colours are sorted, so that their count and the most common
 * one come from one pass.
 */
export function drawn(data: Uint8Array | Uint8ClampedArray, width: number, height: number): boolean {
  const colours = new Int32Array(64);
  let all = 0,
    few = 0,
    wide = 0,
    inked = 0,
    soft = 0;
  for (let by = 0; by + 8 <= height; by += 24)
    for (let bx = 0; bx + 8 <= width; bx += 24, all++) {
      let low = 255,
        high = 0;
      for (let y = 0; y < 8; y++)
        for (let x = 0; x < 8; x++) {
          const i = ((by + y) * width + bx + x) * 4;
          const r = data[i]!,
            g = data[i + 1]!,
            b = data[i + 2]!;
          colours[y * 8 + x] = r | (g << 8) | (b << 16);
          const luma = (19595 * r + 38470 * g + 7471 * b + 32768) >> 16;
          if (luma < low) low = luma;
          if (luma > high) high = luma;
        }
      colours.sort();
      let distinct = 1,
        run = 1,
        most = 1;
      for (let k = 1; k < 64; k++) {
        if (colours[k] === colours[k - 1]) {
          run++;
          if (run > most) most = run;
        } else {
          distinct++;
          run = 1;
        }
      }
      if (distinct <= 8) few++;
      const span = high - low;
      if (span >= 64) {
        wide++;
        if (most >= 16) inked++;
      } else if (span >= 4 && span <= 23) {
        soft++;
      }
    }
  if (!all || few < 0.3 * all) return false;
  return (wide > 0 && inked >= 0.35 * wide) || (soft <= 0.05 * all && wide >= 0.02 * all);
}

/** The flags of begin( ) for a picture: the screen tools and full chroma for a drawn one, unless the options say. */
export function toolsFor(data: Uint8Array | Uint8ClampedArray, width: number, height: number, options: AvifOptions): number {
  const screen = options.tools === undefined ? drawn(data, width, height) : options.tools !== 0;
  const tools = options.tools ?? (screen ? SCREEN | INTRABC : 0);
  return tools | ((options.chroma ?? (screen ? '4:4:4' : '4:2:0')) === '4:4:4' ? FULL_CHROMA : 0);
}

/** What a band is made from, for encodeBand. */
export interface BandJob {
  width: number;
  height: number;
  qindex: number;
  lambda1000: number;
  /** Which band, from 0. */
  band: number;
  /** The alpha (grey levels) instead of the colours. */
  grey: boolean;
  /** Tools for screen content: 0, or SCREEN (1) and INTRABC (2) of encoder.c, and FULL_CHROMA; the same for every band. */
  tools: number;
  /** meanLog( ) of the whole picture, or -1 for no weights; the same for every band. */
  mean: number;
}

/** What is chosen once from the whole picture, before it is cut into bands. */
export interface Picture {
  tools: number;
  mean: number;
}

/** Weights only for photos: on the screenshots they made the colours 0.4% to 3.9% worse at equal quality. */
export function pictureFor(data: Uint8Array | Uint8ClampedArray, width: number, height: number, options: AvifOptions): Picture {
  const tools = toolsFor(data, width, height, options);
  return { tools, mean: options.weights === false || tools & SCREEN ? -1 : meanLog(data, width, height) };
}

/**
 * The alpha is coded with finer steps than the colours: at the same index
 * the edge of a cut-out was off by up to half the scale (127 levels) in
 * places; at 0.6 times the index by at most 49, for about 2% more bytes in
 * the file (measured on a 1024x768 picture at quality 50, 80 and 90).
 */
const ALPHA_STEPS = 0.6;

/** The numbers the module gets for these options, for the colours or the alpha. */
export function settings(options: AvifOptions, grey = false): { qindex: number; lambda1000: number } {
  const qindex = options.qindex ?? qindexFor(options.quality);
  return { qindex: grey ? Math.max(1, Math.round(qindex * ALPHA_STEPS)) : qindex, lambda1000: Math.round((options.lambda ?? LAMBDA) * 1000) };
}

/**
 * Where the bands start, in rows, and then the height: layout_tiles( ) of
 * encoder.c, which a test holds to. A band is a row of tiles of about 1.5
 * million samples; a picture under about 2.3 million is one band.
 */
export function bandsOf(width: number, height: number): number[] {
  const log2 = (block: number, target: number): number => {
    let k = 0;
    while (block << k < target) k++;
    return k;
  };
  const sbCols = Math.ceil(width / 64);
  const sbRows = Math.ceil(height / 64);
  const minCols = log2(64, sbCols);
  const minTiles = Math.max(minCols, log2(2304, sbRows * sbCols));
  const area = 1536 * 1024;
  const wanted = Math.min(log2(1, Math.floor((width * height + area / 2) / area)), log2(1, sbRows));
  const rowsLog2 = Math.min(Math.max(minTiles - minCols, wanted), 6);
  const step = Math.ceil(sbRows / 2 ** rowsLog2);
  const starts: number[] = [];
  for (let start = 0; start < sbRows; start += step) starts.push(start * 64);
  return [...starts, height];
}

/** Whether every pixel is opaque, so that the file needs no alpha. */
export function opaque(data: Uint8Array | Uint8ClampedArray): boolean {
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return false;
  return true;
}

/** The OBUs of a picture from the headers and the tiles of its bands, in order: the frame OBU gets its size. */
export function assemble(head: Uint8Array, bands: Uint8Array[]): Uint8Array {
  const sequence = 2 + head[1]!;
  const payload = head.length - sequence + bands.reduce((sum, band) => sum + band.length, 0);
  const size: number[] = [];
  for (let n = payload; ; n >>>= 7) {
    size.push((n & 127) | (n > 127 ? 128 : 0));
    if (n <= 127) break;
  }
  const out = new Uint8Array(sequence + 1 + size.length + payload);
  out.set(head.subarray(0, sequence));
  out.set([(6 << 3) | 2, ...size], sequence); // OBU_FRAME, obu_has_size_field
  let at = sequence + 1 + size.length;
  out.set(head.subarray(sequence), at);
  at += head.length - sequence;
  for (const band of bands) {
    out.set(band, at);
    at += band.length;
  }
  return out;
}

