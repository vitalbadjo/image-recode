// Shrinking by a windowed-sinc (Lanczos-3) filter, one axis at a time.
// Used where the browser's own scaling skips pixels.
//
// Colour is filtered premultiplied by alpha: otherwise the invisible colour
// of transparent pixels (usually black) would leak into soft edges.

/** Lanczos kernel with three lobes. */
const kernel = (x: number): number => {
  if (x === 0) return 1;
  if (x <= -3 || x >= 3) return 0;
  const px = Math.PI * x;
  return (3 * Math.sin(px) * Math.sin(px / 3)) / (px * px);
};

interface Taps {
  /** First source index of every output position. */
  first: Int32Array;
  /** Weights, `count` per output position; they add up to 1. */
  weights: Float32Array;
  count: number;
}

/** Which source pixels each output pixel is made of. The filter is widened by the reduction factor. */
function taps(from: number, to: number): Taps {
  const factor = Math.max(1, from / to);
  const step = from / to;
  const count = Math.min(from, Math.ceil(factor * 6) + 1);
  const first = new Int32Array(to);
  const weights = new Float32Array(to * count);
  for (let o = 0; o < to; o++) {
    const centre = (o + 0.5) * step - 0.5;
    const start = Math.min(from - count, Math.max(0, Math.ceil(centre - 3 * factor)));
    let sum = 0;
    for (let k = 0; k < count; k++) {
      const w = kernel((start + k - centre) / factor);
      weights[o * count + k] = w;
      sum += w;
    }
    for (let k = 0; k < count; k++) weights[o * count + k] /= sum;
    first[o] = start;
  }
  return { first, weights, count };
}

/** Fraction bits of the values between the two passes. */
const SCALE = 64;

/**
 * Resample RGBA pixels (not premultiplied, rows top to bottom) to `dw` by `dh`.
 * Memory: the result plus `dw * sh * 8` bytes between the passes.
 */
export function resample(src: Uint8Array | Uint8ClampedArray, sw: number, sh: number, dw: number, dh: number): Uint8ClampedArray<ArrayBuffer> {
  // Across: sw x sh -> dw x sh, premultiplied, as 16-bit fixed point.
  const x = taps(sw, dw);
  const mid = new Int16Array(dw * sh * 4);
  for (let row = 0; row < sh; row++) {
    const line = row * sw * 4;
    let out = row * dw * 4;
    for (let o = 0; o < dw; o++, out += 4) {
      let at = line + x.first[o] * 4;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let k = o * x.count, end = k + x.count; k < end; k++, at += 4) {
        const w = x.weights[k];
        const alpha = src[at + 3] * w;
        a += alpha;
        // alpha / 255 premultiplies; the division is done once, below.
        r += src[at] * alpha;
        g += src[at + 1] * alpha;
        b += src[at + 2] * alpha;
      }
      mid[out] = Math.round((r * SCALE) / 255);
      mid[out + 1] = Math.round((g * SCALE) / 255);
      mid[out + 2] = Math.round((b * SCALE) / 255);
      mid[out + 3] = Math.round(a * SCALE);
    }
  }

  // Down: dw x sh -> dw x dh, and back from premultiplied.
  const y = taps(sh, dh);
  const dst = new Uint8ClampedArray(dw * dh * 4);
  const stride = dw * 4;
  for (let o = 0; o < dh; o++) {
    const base = y.first[o] * stride;
    let out = o * stride;
    for (let col = 0; col < stride; col += 4, out += 4) {
      let at = base + col;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let k = o * y.count, end = k + y.count; k < end; k++, at += stride) {
        const w = y.weights[k];
        r += mid[at] * w;
        g += mid[at + 1] * w;
        b += mid[at + 2] * w;
        a += mid[at + 3] * w;
      }
      if (a > 0) {
        // The clamped array rounds and limits to 0..255.
        const back = 255 / a;
        dst[out] = r * back;
        dst[out + 1] = g * back;
        dst[out + 2] = b * back;
        dst[out + 3] = a / SCALE;
      }
    }
  }
  return dst;
}
