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
}

/** The flags of begin( ) in encoder.c. */
const SCREEN = 1,
  INTRABC = 2;
export const FULL_CHROMA = 4;

/**
 * Whether the picture looks drawn rather than photographed: at least 30% of
 * its 8x8 blocks, every third one each way, have one colour or up to 8. On
 * photos even of a clear sky that is at most about 10%; on screenshots,
 * diagrams and pages with photos in them 49% and more.
 */
export function drawn(data: Uint8Array | Uint8ClampedArray, width: number, height: number): boolean {
  const seen: number[] = [];
  let few = 0,
    all = 0;
  for (let by = 0; by + 8 <= height; by += 24)
    for (let bx = 0; bx + 8 <= width; bx += 24, all++) {
      seen.length = 0;
      for (let y = 0; y < 8 && seen.length <= 8; y++)
        for (let x = 0; x < 8 && seen.length <= 8; x++) {
          const i = ((by + y) * width + bx + x) * 4;
          const v = data[i]! | (data[i + 1]! << 8) | (data[i + 2]! << 16);
          if (!seen.includes(v)) seen.push(v);
        }
      if (seen.length <= 8) few++;
    }
  return few >= 0.3 * all && all > 0;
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

