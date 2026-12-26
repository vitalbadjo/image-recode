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

