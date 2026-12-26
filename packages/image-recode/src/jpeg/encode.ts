// Baseline JPEG encoder (ITU-T T.81, sequential DCT, Huffman coding) in a JFIF
// file. Written from the standard. What it adds to a plain encoder:
//   - quantisation tables of its own, flatter than the examples of Annex K;
//   - every block's coefficients are chosen for the least error + lambda * bits;
//   - Huffman tables made for the image (Annex K.2), so the image is walked
//     once and its symbols are kept until the tables are known.
// Only +, -, *, / and Math.sqrt touch the samples, and the constants are
// written out, so every JavaScript engine produces the same bytes.

export interface RawImage {
  /** RGBA, 8 bits per channel, not premultiplied, rows top to bottom. */
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

export interface JpegTuning {
  /** [luma, chroma]: step at the lowest frequency, at quality 50. */
  base?: [number, number];
  /** [luma, chroma]: how much larger the step is at the highest frequency. */
  slope?: [number, number];
  /** [luma, chroma]: lambda as a share of the squared lowest step. 0 turns the choice off. */
  lambda?: [number, number];
  /** Lambda in a block of luma is multiplied by clamp(a + b * deviation, lo, hi). */
  activity?: [number, number, number, number];
  /** How many earlier non-zero coefficients the choice looks back at. */
  window?: number;
}

export interface JpegEncodeOptions {
  /** 0..100, higher is better. Default 80. */
  quality?: number;
  /** '4:2:0' (default) stores colour at half resolution, '4:4:4' at full. */
  chroma?: '4:2:0' | '4:4:4';
  /** Colour under transparent pixels, [red, green, blue]. Default white. */
  background?: [number, number, number];
  /** Encoder internals, for benchmarks and tests. */
  tuning?: JpegTuning;
}

/** Largest side a JPEG frame header can store. */
export const JPEG_MAX_SIDE = 65535;

/** Position in the block (row * 8 + column) of the k-th coefficient in zigzag order. */
const ZIGZAG = new Uint8Array(64);
/** ((u^2 + v^2) / 98) ^ 0.7 for the k-th coefficient, on a grid of 1/4096 so that engines agree. */
const RISE = new Float64Array(64);
for (let k = 0, x = 0, y = 0; k < 64; k++) {
  ZIGZAG[k] = y * 8 + x;
  RISE[k] = Math.round(Math.pow((x * x + y * y) / 98, 0.7) * 4096) / 4096;
  if ((x + y) & 1) {
    if (y === 7) x++;
    else if (x === 0) y++;
    else {
      x--;
      y++;
    }
  } else if (x === 7) y++;
  else if (y === 0) x++;
  else {
    x++;
    y--;
  }
}

// cos(k * pi / 16) / 2, and 1 / (2 * sqrt(2)) for the two sums.
const C0 = 0.35355339059327379;
const C1 = 0.49039264020161522;
const C2 = 0.46193976625564337;
const C3 = 0.41573480615127262;
const C5 = 0.27778511650980114;
const C6 = 0.19134171618254492;
const C7 = 0.097545161008064166;

/** Forward DCT of eight samples `step` apart, in place (T.81, A.3.3, one dimension). */
function dct8(d: Float64Array, at: number, step: number): void {
  const x0 = d[at];
  const x1 = d[at + step];
  const x2 = d[at + 2 * step];
  const x3 = d[at + 3 * step];
  const x4 = d[at + 4 * step];
  const x5 = d[at + 5 * step];
  const x6 = d[at + 6 * step];
  const x7 = d[at + 7 * step];
  const s0 = x0 + x7;
  const s1 = x1 + x6;
  const s2 = x2 + x5;
  const s3 = x3 + x4;
  const d0 = x0 - x7;
  const d1 = x1 - x6;
  const d2 = x2 - x5;
  const d3 = x3 - x4;
  const a = s0 + s3;
  const b = s1 + s2;
  const e = s0 - s3;
  const f = s1 - s2;
  d[at] = (a + b) * C0;
  d[at + 4 * step] = (a - b) * C0;
  d[at + 2 * step] = e * C2 + f * C6;
  d[at + 6 * step] = e * C6 - f * C2;
  d[at + step] = d0 * C1 + d1 * C3 + d2 * C5 + d3 * C7;
  d[at + 3 * step] = d0 * C3 - d1 * C7 - d2 * C1 - d3 * C5;
  d[at + 5 * step] = d0 * C5 - d1 * C1 + d2 * C7 + d3 * C3;
  d[at + 7 * step] = d0 * C7 - d1 * C5 + d2 * C3 - d3 * C1;
}

export interface Huffman {
  /** How many codes have each length, 1..16 (T.81: BITS). */
  bits: Uint16Array;
  /** The symbols in the order of their codes (HUFFVAL). */
  values: number[];
  /** Code length of every symbol, 0 when it has no code. */
  length: Uint8Array;
  code: Uint16Array;
}

/** Huffman table for the symbol counts, codes of at most 16 bits (T.81, K.2 and C.2). */
export function huffman(counts: Uint32Array | number[]): Huffman {
  // The extra symbol 256 takes the code of all ones, which no real symbol may have.
  const freq = new Float64Array(257);
  const size = new Uint8Array(257);
  const other = new Int16Array(257).fill(-1);
  for (let i = 0; i < 256; i++) freq[i] = counts[i];
  freq[256] = 1;
  for (;;) {
    let v1 = -1;
    let v2 = -1;
    for (let i = 0; i < 257; i++) {
      if (!freq[i]) continue;
      if (v1 < 0 || freq[i] <= freq[v1]) {
        v2 = v1;
        v1 = i;
      } else if (v2 < 0 || freq[i] <= freq[v2]) v2 = i;
    }
    if (v2 < 0) break;
    freq[v1] += freq[v2];
    freq[v2] = 0;
    for (size[v1]++; other[v1] >= 0; size[v1]++) v1 = other[v1];
    other[v1] = v2;
    for (size[v2]++; other[v2] >= 0; size[v2]++) v2 = other[v2];
  }
  const bits = new Uint16Array(257);
  for (let i = 0; i < 257; i++) bits[size[i]]++;
  bits[0] = 0;
  for (let i = 256; i > 16; i--) {
    while (bits[i]) {
      let j = i - 2;
      while (!bits[j]) j--;
      bits[i] -= 2;
      bits[i - 1]++;
      bits[j + 1] += 2;
      bits[j]--;
    }
  }
  let last = 16;
  while (last && !bits[last]) last--;
  if (last) bits[last]--;
  // Shortest codes first. Where the limit of 16 bits splits symbols of one
  // length, the commoner ones keep the shorter codes.
  const values: number[] = [];
  for (let i = 0; i < 256; i++) if (size[i]) values.push(i);
  values.sort((a, b) => size[a] - size[b] || counts[b] - counts[a] || a - b);
  const length = new Uint8Array(256);
  const code = new Uint16Array(256);
  for (let n = 1, next = 0, at = 0; n <= 16; n++, next <<= 1) {
    for (let i = 0; i < bits[n]; i++) {
      length[values[at]] = n;
      code[values[at++]] = next++;
    }
  }
  return { bits: bits.subarray(0, 17), values, length, code };
}

const DEFAULTS: Required<JpegTuning> = {
  base: [24, 28.8],
  slope: [0.7, 1],
  lambda: [0.1, 0.06],
  activity: [0.3, 0.07, 0.3, 3],
  window: 4,
};

/** Encode RGBA pixels as a baseline JPEG file. */
export function encodeJpeg(image: RawImage, options: JpegEncodeOptions = {}): Uint8Array {
  const { data, width, height } = image;
  if (!(width > 0 && height > 0 && width <= JPEG_MAX_SIDE && height <= JPEG_MAX_SIDE && data.length >= width * height * 4)) {
    throw new RangeError(`JPEG stores 1 to ${JPEG_MAX_SIDE} pixels per side; this image is ${width}x${height}.`);
  }
  const tuning = { ...DEFAULTS, ...options.tuning };
  const quality = Math.max(0, Math.min(100, options.quality ?? 80));
  // The scale of the steps. `usual` is the scale most JPEG encoders, Chrome's
  // canvas among them, take from a quality; ours is 0.7 * usual ^ (5/8), which
  // gives the same SSIM as Chrome at the same quality (photos, qualities 50..90).
  // Square roots only: Math.pow may differ between engines in the last bit.
  const usual = quality < 50 ? 50 / Math.max(1, quality) : (200 - 2 * quality) / 100;
  const root = Math.sqrt(usual);
  const scale = 0.7 * root * Math.sqrt(Math.sqrt(root));
  const [red, green, blue] = options.background ?? [255, 255, 255];
  const full = options.chroma === '4:4:4';
  /** Side of a minimum coded unit in pixels. */
  const unit = full ? 8 : 16;
  const across = Math.ceil(width / unit);
  const down = Math.ceil(height / unit);
  const lumaWidth = across * unit;
  const chromaWidth = across * 8;

  // [luma, chroma] steps in zigzag order, and what the choice needs from them.
  const steps = [new Uint8Array(64), new Uint8Array(64)];
  const lambdas = [0, 0];
  for (let t = 0; t < 2; t++) {
    for (let k = 0; k < 64; k++) {
      steps[t][k] = Math.max(1, Math.min(255, Math.round(tuning.base[t] * (1 + tuning.slope[t] * RISE[k]) * scale)));
    }
    lambdas[t] = tuning.lambda[t] * steps[t][0] * steps[t][0];
  }

  // One row of units at a time: the samples of the three components, minus 128.
  const luma = new Float32Array(lumaWidth * unit);
  const cb = new Float32Array(chromaWidth * 8);
  const cr = new Float32Array(chromaWidth * 8);
  const share = full ? 1 : 0.25;
  const load = (row: number): void => {
    cb.fill(0);
    cr.fill(0);
    for (let j = 0; j < unit; j++) {
      const line = Math.min(height - 1, row * unit + j) * width;
      const chroma = (full ? j : j >> 1) * chromaWidth;
      for (let x = 0; x < lumaWidth; x++) {
        const i = (line + (x < width ? x : width - 1)) * 4;
        let r = data[i];
        let g = data[i + 1];
        let b = data[i + 2];
        const a = data[i + 3];
        if (a !== 255) {
          r = (r * a + red * (255 - a)) / 255;
          g = (g * a + green * (255 - a)) / 255;
          b = (b * a + blue * (255 - a)) / 255;
        }
        luma[j * lumaWidth + x] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
        const c = chroma + (full ? x : x >> 1);
        cb[c] += (-0.168736 * r - 0.331264 * g + 0.5 * b) * share;
        cr[c] += (0.5 * r - 0.418688 * g - 0.081312 * b) * share;
      }
    }
  };

  // The symbols of the image, kept until the Huffman tables are known: one
  // byte per symbol, then the bits that follow it in one or two bytes.
  let tokens = new Uint8Array(Math.max(4096, across * down * (full ? 3 : 6) * 6));
  let used = 0;
  /** Symbol counts: DC luma, AC luma, DC chroma, AC chroma. */
  const counts = [0, 1, 2, 3].map(() => new Uint32Array(256));
  /** Bits a symbol costs, for the choice of coefficients; the same four tables. */
  const cost = counts.map(() => new Float64Array(256));
  const previous = [0, 0, 0];
  let lambda = 0;

  const block = new Float64Array(64);
  const magnitude = new Float64Array(64);
  /** Squared coefficients 1..k summed: the error of setting them all to zero. */
  const zeroed = new Float64Array(64);
  // The non-zero candidates of a block, in zigzag order; entry 0 is the start.
  const where = new Uint8Array(64);
  const best = new Float64Array(64);
  const level = new Int32Array(64);
  const from = new Uint8Array(64);
  const chosen = new Int32Array(64);

  const put = (count: Uint32Array, symbol: number, value: number): void => {
    count[symbol]++;
    tokens[used++] = symbol;
    const size = symbol & 15;
    if (size > 8) tokens[used++] = value >> 8;
    if (size) tokens[used++] = value;
  };

  const encodeBlock = (samples: Float32Array, at: number, stride: number, component: number): void => {
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) block[y * 8 + x] = samples[at + y * stride + x];
    for (let i = 0; i < 8; i++) dct8(block, i * 8, 1);
    for (let i = 0; i < 8; i++) dct8(block, i, 8);
    const table = component ? 1 : 0;
    const step = steps[table];
    const bits = cost[table * 2 + 1];

    const dc = Math.round(block[0] / step[0]);
    const diff = dc - previous[component];
    previous[component] = dc;
    const dcSize = 32 - Math.clz32(Math.abs(diff));
    put(counts[table * 2], dcSize, diff < 0 ? diff - 1 + (1 << dcSize) : diff);

    let found = 0;
    let sum = 0;
    for (let k = 1; k < 64; k++) {
      const c = Math.abs(block[ZIGZAG[k]]);
      magnitude[k] = c;
      zeroed[k] = sum += c * c;
      chosen[k] = 0;
      if (c * 2 >= step[k]) where[++found] = k;
    }
    let weight = lambda;
    if (!component && weight) {
      const [a, b, low, high] = tuning.activity;
      weight *= Math.max(low, Math.min(high, a + b * Math.sqrt(sum / 64)));
    }
    best[0] = 0;
    for (let m = 1; m <= found; m++) {
      const k = where[m];
      const c = magnitude[k];
      const q = step[k];
      const rounded = Math.floor(c / q + 0.5);
      let least = Infinity;
      for (let n = rounded; n > 0 && n >= rounded - 1; n--) {
        const size = 32 - Math.clz32(n);
        const error = (c - n * q) * (c - n * q);
        for (let p = m - 1; p >= 0; p = p > m - tuning.window ? p - 1 : p ? 0 : -1) {
          const run = k - where[p] - 1;
          const price =
            best[p] + zeroed[k - 1] - zeroed[where[p]] + error + weight * ((run >> 4) * bits[0xf0] + bits[((run & 15) << 4) | size] + size);
          if (price < least) {
            least = price;
            level[m] = n;
            from[m] = p;
          }
        }
        if (!weight) break;
      }
      best[m] = least;
    }
    let end = 0;
    let least = Infinity;
    for (let m = found; m >= 0; m--) {
      const price = best[m] + sum - zeroed[where[m]] + (where[m] < 63 ? weight * bits[0] : 0);
      if (price < least) {
        least = price;
        end = m;
      }
    }
    for (let m = end; m; m = from[m]) chosen[where[m]] = level[m];

    const count = counts[table * 2 + 1];
    let run = 0;
    for (let k = 1; k < 64; k++) {
      const n = chosen[k];
      if (!n) {
        run++;
        continue;
      }
      for (; run > 15; run -= 16) put(count, 0xf0, 0);
      const size = 32 - Math.clz32(n);
      put(count, (run << 4) | size, block[ZIGZAG[k]] < 0 ? (1 << size) - 1 - n : n);
      run = 0;
    }
    if (run) put(count, 0, 0);
  };

  const encodeRow = (row: number, choose: boolean): void => {
    load(row);
    for (let u = 0; u < across; u++) {
      if (tokens.length - used < 1200) {
        const larger = new Uint8Array(tokens.length * 2);
        larger.set(tokens);
        tokens = larger;
      }
      lambda = choose ? lambdas[0] : 0;
      if (full) encodeBlock(luma, u * 8, lumaWidth, 0);
      else for (let b = 0; b < 4; b++) encodeBlock(luma, (b >> 1) * 8 * lumaWidth + u * 16 + (b & 1) * 8, lumaWidth, 0);
      lambda = choose ? lambdas[1] : 0;
      encodeBlock(cb, u * 8, chromaWidth, 1);
      encodeBlock(cr, u * 8, chromaWidth, 2);
    }
  };
  /** Take the cost of every symbol from the counts so far. */
  const price = (): void => {
    for (let t = 0; t < 4; t++) {
      const smoothed = new Uint32Array(256);
      for (let s = 0; s < 256; s++) {
        const valid = t & 1 ? s === 0 || s === 0xf0 || ((s & 15) > 0 && (s & 15) < 11) : s < 12;
        if (valid) smoothed[s] = counts[t][s] * 2 + 1;
      }
      const { length } = huffman(smoothed);
      for (let s = 0; s < 256; s++) cost[t][s] = length[s] || 20;
    }
  };

  // The costs come from what was coded so far, so the first row is coded once
  // by plain rounding to have some, and they are taken again after rows 1, 2,
  // 4, 8 and so on. Costs of the finished image would save 0.3% more (measured).
  const choose = lambdas[0] + lambdas[1] > 0;
  if (choose) {
    encodeRow(0, false);
    price();
    used = 0;
    previous.fill(0);
    for (const count of counts) count.fill(0);
  }
  for (let row = 0, next = 1; row < down; row++) {
    encodeRow(row, choose);
    if (row + 1 === next) {
      price();
      next *= 2;
    }
  }

  const tables = counts.map(huffman);

  // The file: T.81, Annex B, with the JFIF header in APP0.
  let size = 2 + 18 + 2 * 69 + 19 + 14 + 2;
  for (const table of tables) size += 21 + table.values.length;
  let bitCount = 0;
  for (let t = 0; t < 4; t++) for (let s = 0; s < 256; s++) bitCount += counts[t][s] * (tables[t].length[s] + (s & 15));
  let out = new Uint8Array(size + Math.ceil(bitCount / 8) + (bitCount >> 9) + 64);
  let at = 0;
  const bytes = (...list: number[]): void => {
    out.set(list, at);
    at += list.length;
  };
  bytes(0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0);
  for (let t = 0; t < 2; t++) bytes(0xff, 0xdb, 0, 67, t, ...steps[t]);
  const factors = full ? 0x11 : 0x22;
  bytes(0xff, 0xc0, 0, 17, 8, height >> 8, height & 255, width >> 8, width & 255, 3, 1, factors, 0, 2, 0x11, 1, 3, 0x11, 1);
  for (let t = 0; t < 4; t++) {
    const { bits, values } = tables[t];
    bytes(0xff, 0xc4, (values.length + 19) >> 8, (values.length + 19) & 255, ((t & 1) << 4) | (t >> 1), ...bits.subarray(1), ...values);
  }
  bytes(0xff, 0xda, 0, 12, 3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0);

  // The entropy-coded segment: the kept symbols with their final codes.
  let hold = 0;
  let held = 0;
  const write = (value: number, count: number): void => {
    hold = (hold << count) | value;
    held += count;
    while (held >= 8) {
      const byte = (hold >> (held - 8)) & 255;
      out[at++] = byte;
      if (byte === 255) out[at++] = 0;
      held -= 8;
    }
    hold &= (1 << held) - 1;
  };
  const blocks = full ? 3 : 6;
  for (let read = 0, n = 0; read < used; n++) {
    if (out.length - at < 2048) {
      const larger = new Uint8Array(out.length * 2);
      larger.set(out);
      out = larger;
    }
    const table = n % blocks < blocks - 2 ? 0 : 2;
    for (let k = 0; k < 64; ) {
      const { length, code } = tables[k ? table + 1 : table];
      const symbol = tokens[read++];
      write(code[symbol], length[symbol]);
      const bitsAfter = symbol & 15;
      if (bitsAfter > 8) write(tokens[read++], bitsAfter - 8);
      if (bitsAfter) write(tokens[read++], Math.min(8, bitsAfter));
      if (!k) k = 1;
      else if (!symbol) break;
      else k += bitsAfter ? (symbol >> 4) + 1 : 16;
    }
  }
  if (held) write((1 << (8 - held)) - 1, 8 - held);
  bytes(0xff, 0xd9);
  return out.subarray(0, at);
}
