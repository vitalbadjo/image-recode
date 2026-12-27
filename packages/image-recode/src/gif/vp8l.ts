// WebP lossless (VP8L, RFC 9649, section 3) for frames with few colours:
// screen recordings, drawings, text. Pictures of up to 256 colours are
// stored as indices into a colour table (the colour indexing transform),
// several indices to a pixel when there are 16 colours or fewer; the rest as
// ARGB without transforms. Repeats are coded as backward references found
// through hash chains, with a look one pixel ahead for short ones. One prefix code group and a colour cache.

import { BitWriter, buildCode, codeLengths, lengthPrefix, writeCode, type PrefixCode } from '../webp/alpha.ts';

/** (xi, yi) of the 120 short distance codes (RFC 9649, section 3.6.2.2). */
const DISTANCE_MAP = [
  0, 1, 1, 0, 1, 1, -1, 1, 0, 2, 2, 0, 1, 2, -1, 2, 2, 1, -2, 1, 2, 2, -2, 2, 0, 3, 3, 0, 1, 3, -1, 3, 3, 1, -3, 1, 2, 3, -2, 3, 3, 2, -3, 2, 0, 4, 4, 0,
  1, 4, -1, 4, 4, 1, -4, 1, 3, 3, -3, 3, 2, 4, -2, 4, 4, 2, -4, 2, 0, 5, 3, 4, -3, 4, 4, 3, -4, 3, 5, 0, 1, 5, -1, 5, 5, 1, -5, 1, 2, 5, -2, 5, 5, 2,
  -5, 2, 4, 4, -4, 4, 3, 5, -3, 5, 5, 3, -5, 3, 0, 6, 6, 0, 1, 6, -1, 6, 6, 1, -6, 1, 2, 6, -2, 6, 6, 2, -6, 2, 4, 5, -4, 5, 5, 4, -5, 4, 3, 6, -3, 6,
  6, 3, -6, 3, 0, 7, 7, 0, 1, 7, -1, 7, 5, 5, -5, 5, 7, 1, -7, 1, 4, 6, -4, 6, 6, 4, -6, 4, 2, 7, -2, 7, 7, 2, -7, 2, 3, 7, -3, 7, 7, 3, -7, 3, 5, 6,
  -5, 6, 6, 5, -6, 5, 8, 0, 4, 7, -4, 7, 7, 4, -7, 4, 8, 1, 8, 2, 6, 6, -6, 6, 8, 3, 5, 7, -5, 7, 7, 5, -7, 5, 8, 4, 6, 7, -6, 7, 7, 6, -7, 6, 8, 5,
  7, 7, -7, 7, 8, 6, 8, 7,
];

/** Short code (1..120) by (yi * 17 + xi + 8), or 0. */
const SHORT = (() => {
  const table = new Uint8Array(8 * 17);
  for (let i = 0; i < 120; i++) table[DISTANCE_MAP[i * 2 + 1] * 17 + DISTANCE_MAP[i * 2] + 8] = i + 1;
  return table;
})();

/** The distance code of a distance in pixels, for an image `width` wide. */
function distanceCode(distance: number, width: number): number {
  const yi = Math.floor(distance / width);
  const xi = distance - yi * width;
  if (yi < 8 && xi <= 8) {
    const code = SHORT[yi * 17 + xi + 8];
    if (code) return code;
  }
  if (yi + 1 < 8 && width - xi <= 8) {
    const code = SHORT[(yi + 1) * 17 + (xi - width) + 8];
    if (code) return code;
  }
  return distance + 120;
}

const MAX_LENGTH = 4096;
const MIN_LENGTH = 3;
/** Copies shorter than this are checked against a copy from the next pixel. */
const LAZY = 32;
const CHAIN = 32;
const HASH_BITS = 16;
/** The longest distance the 40 distance prefix codes reach. */
const MAX_DISTANCE = (1 << 20) - 120;

/**
 * Backward references over `pixels`. Tokens: a pixel index for a literal
 * (length 0), or a copy (length >= MIN_LENGTH, distance in pixels).
 */
function references(pixels: Uint32Array, width: number, lazy: number): { lengths: Uint16Array; distances: Uint32Array; count: number } {
  const n = pixels.length;
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const chain = new Int32Array(n);
  const lengths = new Uint16Array(n);
  const distances = new Uint32Array(n);
  let count = 0;
  const hash = (i: number): number => (Math.imul(pixels[i], 0x9e3779b1) ^ Math.imul(pixels[i + 1], 0x85ebca6b) ^ Math.imul(pixels[i + 2], 0xc2b2ae35)) >>> (32 - HASH_BITS);
  const insert = (i: number): void => {
    if (i + 2 >= n) return;
    const h = hash(i);
    chain[i] = head[h];
    head[h] = i;
  };
  const matchAt = (i: number, from: number, limit: number): number => {
    let l = 0;
    while (l < limit && pixels[from + l] === pixels[i + l]) l++;
    return l;
  };
  /** The longest copy for pixel i: [length, distance]. */
  const find = (i: number): [number, number] => {
    const limit = Math.min(MAX_LENGTH, n - i);
    let bestLength = 0;
    let bestDistance = 0;
    if (limit < MIN_LENGTH) return [0, 0];
    // The pixel on the left and the one above first: they code shortest.
    for (const d of [1, width]) {
      if (d <= i && d <= MAX_DISTANCE) {
        const l = matchAt(i, i - d, limit);
        if (l > bestLength) {
          bestLength = l;
          bestDistance = d;
        }
      }
    }
    if (bestLength < limit && i + 2 < n) {
      let candidate = head[hash(i)];
      for (let tries = 0; candidate >= 0 && i - candidate <= MAX_DISTANCE && tries < CHAIN && bestLength < limit; tries++, candidate = chain[candidate]) {
        if (pixels[candidate + bestLength] !== pixels[i + bestLength]) continue;
        const l = matchAt(i, candidate, limit);
        if (l > bestLength) {
          bestLength = l;
          bestDistance = i - candidate;
        }
      }
    }
    return [bestLength, bestDistance];
  };
  let next: [number, number] | null = null;
  for (let i = 0; i < n; ) {
    const [bestLength, bestDistance] = next ?? find(i);
    next = null;
    if (bestLength >= MIN_LENGTH && bestLength < lazy && i + 1 < n) {
      // Lazy: if the copy from the next pixel is clearly longer, this pixel goes as a literal.
      insert(i);
      const after = find(i + 1);
      if (after[0] > bestLength) {
        lengths[count] = 0;
        distances[count++] = i;
        next = after;
        i++;
        continue;
      }
      lengths[count] = bestLength;
      distances[count++] = bestDistance;
      for (let k = 1; k < bestLength; k++) insert(i + k);
      i += bestLength;
    } else if (bestLength >= MIN_LENGTH) {
      lengths[count] = bestLength;
      distances[count++] = bestDistance;
      for (let k = 0; k < bestLength; k++) insert(i + k);
      i += bestLength;
    } else {
      lengths[count] = 0;
      distances[count++] = i;
      insert(i);
      i++;
    }
  }
  return { lengths, distances, count };
}

/** Write an entropy-coded image (RFC 9649, section 3.7.2). `main` adds the meta prefix bit of the main image. */
/** Index of a colour in a colour cache of `bits` bits (RFC 9649, section 3.6.3). */
const cacheIndex = (argb: number, bits: number): number => Math.imul(0x1e35a7bd, argb) >>> (32 - bits);

/** Bits a histogram costs at best (Shannon), to compare choices without writing them. */
function entropy(histogram: Uint32Array): number {
  let total = 0;
  for (const n of histogram) total += n;
  let bits = 0;
  for (const n of histogram) if (n) bits -= n * Math.log2(n / total);
  return bits;
}

/**
 * The symbols of the tokens with a colour cache of `bits` bits (0: none).
 * Literals found in the cache become cache symbols; `cached[i]` holds the
 * cache index of token i, or -1.
 */
function tally(pixels: Uint32Array, lengths: Uint16Array, count: number, codes: Uint32Array, bits: number, cached: Int16Array | null) {
  const green = new Uint32Array(256 + 24 + (bits ? 1 << bits : 0));
  const red = new Uint32Array(256);
  const blue = new Uint32Array(256);
  const alpha = new Uint32Array(256);
  const distance = new Uint32Array(40);
  const cache = bits ? new Uint32Array(1 << bits) : null;
  const known = bits ? new Uint8Array(1 << bits) : null;
  let extra = 0;
  for (let i = 0, at = 0; i < count; i++) {
    if (lengths[i] === 0) {
      const v = pixels[at];
      const slot = cache ? cacheIndex(v, bits) : 0;
      if (cache && known![slot] && cache[slot] === v) {
        green[280 + slot]++;
        if (cached) cached[i] = slot;
      } else {
        green[(v >>> 8) & 255]++;
        red[(v >>> 16) & 255]++;
        blue[v & 255]++;
        alpha[v >>> 24]++;
        if (cached) cached[i] = -1;
      }
      if (cache) {
        cache[slot] = v;
        known![slot] = 1;
      }
      at++;
    } else {
      const lp = lengthPrefix(lengths[i]);
      green[256 + lp.symbol]++;
      const dp = lengthPrefix(codes[i]);
      distance[dp.symbol]++;
      extra += lp.bits + dp.bits;
      if (cache) {
        for (let k = 0; k < lengths[i]; k++) {
          const v = pixels[at + k];
          const slot = cacheIndex(v, bits);
          cache[slot] = v;
          known![slot] = 1;
        }
      }
      at += lengths[i];
    }
  }
  return { green, red, blue, alpha, distance, extra };
}

/** Write an entropy-coded image (RFC 9649, section 3.7.2). `main` adds the meta prefix bit of the main image. */
function writeImage(out: BitWriter, pixels: Uint32Array, width: number, main: boolean, lazy = LAZY): void {
  const { lengths, distances, count } = references(pixels, width, lazy);
  const codes = new Uint32Array(count);
  for (let i = 0; i < count; i++) if (lengths[i]) codes[i] = distanceCode(distances[i], width);
  // The colour cache size that codes shortest, or none.
  let bits = 0;
  let best = Infinity;
  for (let b = 0; b <= 10; b++) {
    const t = tally(pixels, lengths, count, codes, b, null);
    // A rough price for the code lengths themselves.
    const cost = entropy(t.green) + entropy(t.red) + entropy(t.blue) + entropy(t.alpha) + entropy(t.distance) + t.extra + (b ? (1 << b) * 2 : 0);
    if (cost < best) {
      best = cost;
      bits = b;
    } else if (b > 1 && b > bits + 1) {
      // The price rises with the size past its lowest point: stop at the second size that is worse.
      break;
    }
  }
  const cached = new Int16Array(count);
  const t = tally(pixels, lengths, count, codes, bits, cached);
  const code = (histogram: Uint32Array): PrefixCode => buildCode(codeLengths(histogram, 15));
  const g = code(t.green);
  const r = code(t.red);
  const b = code(t.blue);
  const a = code(t.alpha);
  const d = code(t.distance);
  if (bits) {
    out.put(1, 1);
    out.put(bits, 4);
  } else {
    out.put(0, 1);
  }
  if (main) out.put(0, 1); // one prefix code group
  for (const c of [g, r, b, a, d]) writeCode(out, c);
  const put = (c: PrefixCode, symbol: number): void => {
    if (!c.single) out.put(c.codes[symbol], c.lengths[symbol]);
  };
  const extra = (n: number, value: number): void => {
    // The writer takes at most 16 bits at a time.
    if (n > 16) {
      out.put(value & 0xffff, 16);
      out.put(value >>> 16, n - 16);
    } else if (n) {
      out.put(value, n);
    }
  };
  for (let i = 0, at = 0; i < count; i++) {
    if (lengths[i] === 0) {
      if (bits && cached[i] >= 0) {
        put(g, 280 + cached[i]);
      } else {
        const v = pixels[at];
        put(g, (v >>> 8) & 255);
        put(r, (v >>> 16) & 255);
        put(b, v & 255);
        put(a, v >>> 24);
      }
      at++;
    } else {
      const lp = lengthPrefix(lengths[i]);
      put(g, 256 + lp.symbol);
      extra(lp.bits, lp.extra);
      const dp = lengthPrefix(codes[i]);
      put(d, dp.symbol);
      extra(dp.bits, dp.extra);
      at += lengths[i];
    }
  }
}

/**
 * Encode ARGB pixels (0xAARRGGBB) as a VP8L bitstream, the payload of a
 * 'VP8L' chunk. Exact.
 */
export function encodeVp8l(argb: Uint32Array, width: number, height: number): Uint8Array {
  let transparent = false;
  const colours = new Map<number, number>();
  // Neighbours repeat: look up only when the colour changes.
  let previous = -1;
  for (let i = 0; i < argb.length; i++) {
    const v = argb[i];
    if (v === previous) continue;
    previous = v;
    if (v >>> 24 !== 255) transparent = true;
    if (colours.size <= 256 && !colours.has(v)) colours.set(v, colours.size);
  }
  const out = new BitWriter(argb.length >> 2);
  out.put(0x2f, 8);
  out.put(width - 1, 14);
  out.put(height - 1, 14);
  out.put(transparent ? 1 : 0, 1);
  out.put(0, 3);
  if (colours.size <= 256) {
    // Colour indexing transform. The table in order of brightness: neighbours in it differ little, which codes the table
    // and the bundled indices shorter than the order the colours first appear in.
    const luma = (v: number): number => ((v >>> 16) & 255) * 2 + ((v >>> 8) & 255) * 5 + (v & 255) + (v >>> 24) * 8;
    const table = [...colours.keys()].sort((a, b) => luma(a) - luma(b) || a - b);
    table.forEach((v, i) => colours.set(v, i));
    out.put(1, 1);
    out.put(3, 2);
    out.put(table.length - 1, 8);
    // The table is coded as an image of one row, each entry minus the one before.
    const deltas = new Uint32Array(table.length);
    for (let i = 0; i < table.length; i++) {
      const v = table[i];
      const p = i ? table[i - 1] : 0;
      deltas[i] =
        ((((v >>> 24) - (p >>> 24)) & 255) << 24) |
        ((((v >>> 16) - (p >>> 16)) & 255) << 16) |
        ((((v >>> 8) - (p >>> 8)) & 255) << 8) |
        ((v - p) & 255);
    }
    writeImage(out, deltas, table.length, false);
    // Indices bundled: 8, 4 or 2 to a pixel for up to 2, 4 or 16 colours.
    const bits = table.length <= 2 ? 3 : table.length <= 4 ? 2 : table.length <= 16 ? 1 : 0;
    const per = 1 << bits;
    const indexBits = 8 >> bits;
    const packedWidth = Math.ceil(width / per);
    const packed = new Uint32Array(packedWidth * height);
    let last = -1;
    let index = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const v = argb[y * width + x];
        if (v !== last) {
          last = v;
          index = colours.get(v)!;
        }
        packed[y * packedWidth + (x >> bits)] |= index << (8 + (x & (per - 1)) * indexBits);
      }
    }
    for (let i = 0; i < packed.length; i++) packed[i] = (packed[i] | 0xff000000) >>> 0;
    out.put(0, 1); // no more transforms
    writeImage(out, packed, packedWidth, true);
  } else {
    out.put(0, 1); // no transforms
    // Many colours, as in video: short copies abound, and checking each against the next pixel costs more than it saves.
    writeImage(out, argb, width, true, 0);
  }
  return out.finish();
}
