// Lossy VP8 key-frame encoder, written from RFC 6386.
//
// What it does, in order:
//   1. RGB -> YUV 4:2:0, padded to whole 16x16 macroblocks.
//   2. For every macroblock: pick an intra prediction mode, transform the
//      residual (DCT, plus a Walsh-Hadamard pass over the 16 luma DCs),
//      quantize, and rebuild the pixels exactly as a decoder will, because the
//      next macroblock predicts from them.
//   3. Count how often each branch of the token tree is taken, send better
//      token probabilities where that pays off, then write the tokens.
//
// Deliberately left out: 4x4 luma prediction (B_PRED), segments, several
// token partitions and rate-distortion optimisation. Files stay valid; they
// are just somewhat larger than what a tuned encoder produces.

import { BoolEncoder } from './boolenc.ts';
import { AC_Q, COEFF_UPDATE_PROBS, DC_Q, DEFAULT_COEFF_PROBS } from './tables.ts';

/** Section 13: position in zigzag scan order -> raster index in a 4x4 block. */
const ZIGZAG = [0, 1, 4, 8, 5, 2, 3, 6, 9, 12, 13, 10, 7, 11, 14, 15];
/** Section 13.3: scan position -> probability band. Entry 16 is never read. */
const BANDS = [0, 1, 2, 3, 6, 4, 5, 6, 6, 6, 6, 6, 6, 6, 6, 7, 0];

// Section 13.2: fixed probabilities of the extra bits of dct_cat1..dct_cat6.
const CAT_PROBS = [
  [159],
  [165, 145],
  [173, 148, 140],
  [176, 155, 140, 135],
  [180, 157, 141, 134, 130],
  [254, 254, 243, 230, 196, 177, 153, 140, 133, 130, 129],
];

// Intra modes, in the order of the key-frame trees (sections 11.2, 11.3).
const DC_PRED = 0;
const V_PRED = 1;
const H_PRED = 2;
// 3 is TM_PRED ("true motion"): left + above - corner.

// Token block types (section 13.3).
const TYPE_Y_AFTER_Y2 = 0;
const TYPE_Y2 = 1;
const TYPE_CHROMA = 2;

/** 25 blocks per macroblock: Y2, 16 luma, 4 U, 4 V; 16 coefficients each. */
const MB_COEFFS = 25 * 16;

/** VP8 stores width and height in 14 bits. */
export const MAX_DIMENSION = 16383;

export interface Vp8Tuning {
  /** Quantizer index 0..127; overrides the quality mapping. */
  qIndex?: number;
  /** Loop filter level 0..63; overrides the default. */
  filterLevel?: number;
  /**
   * Receives the encoder's own reconstruction, before the loop filter. Tests
   * compare it with what a reference decoder produces from the same file.
   * Each plane has a one-pixel border on the top and left.
   */
  inspect?: (reconstruction: {
    y: Uint8Array;
    u: Uint8Array;
    v: Uint8Array;
    yStride: number;
    uvStride: number;
  }) => void;
}

/** Map quality 0..100 to a quantizer index 0..127 (0 is the finest). */
export function qualityToQIndex(quality: number): number {
  const q = Math.min(100, Math.max(0, quality)) / 100;
  // Steeper near the top, so that the upper half of the scale stays useful.
  const x = q < 0.75 ? q * (2 / 3) : 2 * q - 1;
  return Math.round(127 * (1 - Math.cbrt(x)));
}

const clamp255 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v);

// ---------------------------------------------------------------------------
// Colour conversion

interface Planes {
  /** Width and height in macroblocks. */
  mbw: number;
  mbh: number;
  y: Uint8Array;
  u: Uint8Array;
  v: Uint8Array;
}

/** BT.601 studio-range YUV 4:2:0; edges are replicated into the padding. */
function toYuv420(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number): Planes {
  const mbw = (width + 15) >> 4;
  const mbh = (height + 15) >> 4;
  const W = mbw * 16;
  const H = mbh * 16;
  const y = new Uint8Array(W * H);
  const cw = W >> 1;
  const ch = H >> 1;
  const u = new Uint8Array(cw * ch);
  const v = new Uint8Array(cw * ch);

  for (let py = 0; py < height; py++) {
    let s = py * width * 4;
    let d = py * W;
    for (let px = 0; px < width; px++, s += 4) {
      y[d++] = ((16829 * rgba[s] + 33039 * rgba[s + 1] + 6416 * rgba[s + 2] + 32768) >> 16) + 16;
    }
    const last = y[d - 1];
    for (let px = width; px < W; px++) y[d++] = last;
  }
  for (let py = height; py < H; py++) y.copyWithin(py * W, (height - 1) * W, height * W);

  // Chroma: average each 2x2 group of RGB pixels, then convert.
  const usedW = (width + 1) >> 1;
  const usedH = (height + 1) >> 1;
  for (let cy = 0; cy < usedH; cy++) {
    const y0 = cy * 2;
    const y1 = Math.min(y0 + 1, height - 1);
    let d = cy * cw;
    for (let cx = 0; cx < usedW; cx++) {
      const x0 = cx * 2;
      const x1 = Math.min(x0 + 1, width - 1);
      const a = (y0 * width + x0) * 4;
      const b = (y0 * width + x1) * 4;
      const c = (y1 * width + x0) * 4;
      const e = (y1 * width + x1) * 4;
      const r = rgba[a] + rgba[b] + rgba[c] + rgba[e];
      const g = rgba[a + 1] + rgba[b + 1] + rgba[c + 1] + rgba[e + 1];
      const bl = rgba[a + 2] + rgba[b + 2] + rgba[c + 2] + rgba[e + 2];
      u[d] = ((-9714 * r - 19070 * g + 28784 * bl + 131072) >> 18) + 128;
      v[d] = ((28784 * r - 24103 * g - 4681 * bl + 131072) >> 18) + 128;
      d++;
    }
    const lu = u[d - 1];
    const lv = v[d - 1];
    for (let cx = usedW; cx < cw; cx++, d++) {
      u[d] = lu;
      v[d] = lv;
    }
  }
  for (let cy = usedH; cy < ch; cy++) {
    u.copyWithin(cy * cw, (usedH - 1) * cw, usedH * cw);
    v.copyWithin(cy * cw, (usedH - 1) * cw, usedH * cw);
  }
  return { mbw, mbh, y, u, v };
}

// ---------------------------------------------------------------------------
// Transforms

const K1 = 1.3065629648763766; // sqrt(2) * cos(pi / 8)
const K2 = 0.541196100146197; // sqrt(2) * sin(pi / 8)
const tmp = new Float64Array(16);

/**
 * Forward 4x4 DCT, scaled to be the inverse of `idct`: a flat block of value
 * r becomes a DC of 8r. `src` holds a residual in raster order.
 */
function fdct(src: Int16Array, s: number, out: Int16Array, o: number): void {
  for (let i = 0; i < 4; i++) {
    const p = s + i * 4;
    const a = src[p] + src[p + 3];
    const b = src[p + 1] + src[p + 2];
    const c = src[p + 1] - src[p + 2];
    const d = src[p] - src[p + 3];
    tmp[i * 4] = a + b;
    tmp[i * 4 + 1] = d * K1 + c * K2;
    tmp[i * 4 + 2] = a - b;
    tmp[i * 4 + 3] = d * K2 - c * K1;
  }
  for (let i = 0; i < 4; i++) {
    const a = tmp[i] + tmp[12 + i];
    const b = tmp[4 + i] + tmp[8 + i];
    const c = tmp[4 + i] - tmp[8 + i];
    const d = tmp[i] - tmp[12 + i];
    out[o + i] = Math.round((a + b) / 2);
    out[o + 4 + i] = Math.round((d * K1 + c * K2) / 2);
    out[o + 8 + i] = Math.round((a - b) / 2);
    out[o + 12 + i] = Math.round((d * K2 - c * K1) / 2);
  }
}

const itmp = new Int32Array(16);

/** Inverse DCT, bit-exact with section 14.3; adds the result to a prediction. */
function idctAdd(
  coeffs: Int32Array,
  pred: Uint8Array,
  p: number,
  pStride: number,
  dst: Uint8Array,
  d: number,
  dStride: number,
): void {
  for (let i = 0; i < 4; i++) {
    const c0 = coeffs[i];
    const c4 = coeffs[4 + i];
    const c8 = coeffs[8 + i];
    const c12 = coeffs[12 + i];
    const a1 = c0 + c8;
    const b1 = c0 - c8;
    const c1 = ((c4 * 35468) >> 16) - (c12 + ((c12 * 20091) >> 16));
    const d1 = c4 + ((c4 * 20091) >> 16) + ((c12 * 35468) >> 16);
    itmp[i] = a1 + d1;
    itmp[12 + i] = a1 - d1;
    itmp[4 + i] = b1 + c1;
    itmp[8 + i] = b1 - c1;
  }
  for (let i = 0; i < 4; i++) {
    const r = i * 4;
    const c0 = itmp[r];
    const c1x = itmp[r + 1];
    const c2 = itmp[r + 2];
    const c3 = itmp[r + 3];
    const a1 = c0 + c2;
    const b1 = c0 - c2;
    const c1 = ((c1x * 35468) >> 16) - (c3 + ((c3 * 20091) >> 16));
    const d1 = c1x + ((c1x * 20091) >> 16) + ((c3 * 35468) >> 16);
    const pp = p + i * pStride;
    const dd = d + i * dStride;
    dst[dd] = clamp255(pred[pp] + ((a1 + d1 + 4) >> 3));
    dst[dd + 1] = clamp255(pred[pp + 1] + ((b1 + c1 + 4) >> 3));
    dst[dd + 2] = clamp255(pred[pp + 2] + ((b1 - c1 + 4) >> 3));
    dst[dd + 3] = clamp255(pred[pp + 3] + ((a1 - d1 + 4) >> 3));
  }
}

/** Forward Walsh-Hadamard transform over the 16 luma DCs, inverse of `iwht`. */
function fwht(src: Int32Array, out: Int32Array): void {
  for (let i = 0; i < 4; i++) {
    const p = i * 4;
    const a = src[p] + src[p + 3];
    const b = src[p + 1] + src[p + 2];
    const c = src[p + 1] - src[p + 2];
    const d = src[p] - src[p + 3];
    itmp[p] = a + b;
    itmp[p + 1] = c + d;
    itmp[p + 2] = a - b;
    itmp[p + 3] = d - c;
  }
  for (let i = 0; i < 4; i++) {
    const a = itmp[i] + itmp[12 + i];
    const b = itmp[4 + i] + itmp[8 + i];
    const c = itmp[4 + i] - itmp[8 + i];
    const d = itmp[i] - itmp[12 + i];
    out[i] = (a + b + 1) >> 1;
    out[4 + i] = (c + d + 1) >> 1;
    out[8 + i] = (a - b + 1) >> 1;
    out[12 + i] = (d - c + 1) >> 1;
  }
}

/** Inverse Walsh-Hadamard transform, bit-exact with section 14.3. */
function iwht(src: Int32Array, out: Int32Array): void {
  for (let i = 0; i < 4; i++) {
    const a1 = src[i] + src[12 + i];
    const b1 = src[4 + i] + src[8 + i];
    const c1 = src[4 + i] - src[8 + i];
    const d1 = src[i] - src[12 + i];
    itmp[i] = a1 + b1;
    itmp[4 + i] = c1 + d1;
    itmp[8 + i] = a1 - b1;
    itmp[12 + i] = d1 - c1;
  }
  for (let i = 0; i < 4; i++) {
    const p = i * 4;
    const a1 = itmp[p] + itmp[p + 3];
    const b1 = itmp[p + 1] + itmp[p + 2];
    const c1 = itmp[p + 1] - itmp[p + 2];
    const d1 = itmp[p] - itmp[p + 3];
    out[p] = (a1 + b1 + 3) >> 3;
    out[p + 1] = (c1 + d1 + 3) >> 3;
    out[p + 2] = (a1 - b1 + 3) >> 3;
    out[p + 3] = (d1 - c1 + 3) >> 3;
  }
}

// ---------------------------------------------------------------------------
// Intra prediction (section 12)

/**
 * Fill an n x n prediction block. `rec` is the reconstructed plane with a
 * one-pixel border: the row above the frame holds 127, the column to the left
 * holds 129, so V, H and TM need no special cases. Only DC looks at whether
 * the neighbours really exist.
 */
function predict(
  mode: number,
  rec: Uint8Array,
  pos: number,
  stride: number,
  n: number,
  hasAbove: boolean,
  hasLeft: boolean,
  out: Uint8Array,
  o: number,
): void {
  const above = pos - stride;
  if (mode === DC_PRED) {
    let sum = 0;
    let count = 0;
    if (hasAbove) {
      for (let i = 0; i < n; i++) sum += rec[above + i];
      count += n;
    }
    if (hasLeft) {
      for (let i = 0; i < n; i++) sum += rec[pos + i * stride - 1];
      count += n;
    }
    const dc = count ? ((sum + (count >> 1)) / count) | 0 : 128;
    out.fill(dc, o, o + n * n);
  } else if (mode === V_PRED) {
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) out[o + r * n + c] = rec[above + c];
    }
  } else if (mode === H_PRED) {
    for (let r = 0; r < n; r++) out.fill(rec[pos + r * stride - 1], o + r * n, o + r * n + n);
  } else {
    // TM_PRED
    const corner = rec[above - 1];
    for (let r = 0; r < n; r++) {
      const left = rec[pos + r * stride - 1] - corner;
      for (let c = 0; c < n; c++) out[o + r * n + c] = clamp255(left + rec[above + c]);
    }
  }
}

/** A plane with the 127 / 129 border described above. */
function borderedPlane(w: number, h: number): { data: Uint8Array; stride: number } {
  const stride = w + 1;
  const data = new Uint8Array(stride * (h + 1));
  data.fill(127, 0, stride);
  for (let r = 1; r <= h; r++) data[r * stride] = 129;
  return { data, stride };
}

// ---------------------------------------------------------------------------
// Encoder

export function encodeVp8(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  quality: number,
  tuning: Vp8Tuning = {},
): Uint8Array {
  if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw new RangeError(`VP8 frames are 1..${MAX_DIMENSION} pixels on each side`);
  }
  if (rgba.length < width * height * 4) throw new RangeError('pixel buffer is too short');

  const qi = tuning.qIndex ?? qualityToQIndex(quality);
  const { mbw, mbh, y: srcY, u: srcU, v: srcV } = toYuv420(rgba, width, height);
  const W = mbw * 16;
  const cw = mbw * 8;

  // Quantizer steps (sections 9.6, 14.1); no per-plane deltas are used.
  const yAc = AC_Q[qi];
  const y2Dc = DC_Q[qi] * 2;
  const y2Ac = Math.max(8, ((AC_Q[qi] * 155) / 100) | 0);
  const uvDc = Math.min(132, DC_Q[qi]);
  const uvAc = AC_Q[qi];

  const recY = borderedPlane(W, mbh * 16);
  const recU = borderedPlane(cw, mbh * 8);
  const recV = borderedPlane(cw, mbh * 8);

  const mbCount = mbw * mbh;
  /** Quantized coefficients in scan order, MB_COEFFS per macroblock. */
  const levels = new Int16Array(mbCount * MB_COEFFS);
  const yModes = new Uint8Array(mbCount);
  const uvModes = new Uint8Array(mbCount);
  const skip = new Uint8Array(mbCount);

  const preds = new Uint8Array(4 * 256);
  const predsU = new Uint8Array(4 * 64);
  const predsV = new Uint8Array(4 * 64);
  const res = new Int16Array(16);
  const coef = new Int16Array(16);
  const dcs = new Int32Array(16);
  const y2 = new Int32Array(16);
  const deq = new Int32Array(16);
  const yCoefs = new Int16Array(256);

  /** Quantize one coefficient: round to nearest with a small dead zone. */
  const quant = (c: number, step: number, bias: number): number => {
    const a = c < 0 ? -c : c;
    let l = ((a + step * bias) / step) | 0;
    if (l > 2047) l = 2047;
    return c < 0 ? -l : l;
  };

  /** Sum of squared differences between a source block and a prediction. */
  const sse = (
    src: Uint8Array,
    s: number,
    sStride: number,
    pred: Uint8Array,
    p: number,
    n: number,
  ): number => {
    let sum = 0;
    for (let r = 0; r < n; r++) {
      const sp = s + r * sStride;
      const pp = p + r * n;
      for (let c = 0; c < n; c++) {
        const d = src[sp + c] - pred[pp + c];
        sum += d * d;
      }
    }
    return sum;
  };

  /** Transform, quantize and rebuild the four 4x4 blocks of one chroma plane. */
  const codeChroma = (
    src: Uint8Array,
    rec: { data: Uint8Array; stride: number },
    pred: Uint8Array,
    predOff: number,
    mbx: number,
    mby: number,
    lv: number,
  ): void => {
    for (let b = 0; b < 4; b++) {
      const bx = (b & 1) * 4;
      const by = (b >> 1) * 4;
      for (let r = 0; r < 4; r++) {
        const sp = (mby * 8 + by + r) * cw + mbx * 8 + bx;
        const pp = predOff + (by + r) * 8 + bx;
        for (let c = 0; c < 4; c++) res[r * 4 + c] = src[sp + c] - pred[pp + c];
      }
      fdct(res, 0, coef, 0);
      const base = lv + b * 16;
      for (let n = 0; n < 16; n++) {
        const step = n === 0 ? uvDc : uvAc;
        const l = quant(coef[ZIGZAG[n]], step, n === 0 ? 0.5 : 0.36);
        levels[base + n] = l;
        deq[ZIGZAG[n]] = l * step;
      }
      const pos = (mby * 8 + by + 1) * rec.stride + mbx * 8 + bx + 1;
      idctAdd(deq, pred, predOff + by * 8 + bx, 8, rec.data, pos, rec.stride);
    }
  };

  for (let mby = 0; mby < mbh; mby++) {
    for (let mbx = 0; mbx < mbw; mbx++) {
      const mb = mby * mbw + mbx;
      const lv = mb * MB_COEFFS;
      const hasAbove = mby > 0;
      const hasLeft = mbx > 0;

      // --- Luma: choose the 16x16 mode with the smallest residual energy.
      const yPos = (mby * 16 + 1) * recY.stride + mbx * 16 + 1;
      const ySrc = mby * 16 * W + mbx * 16;
      let best = 0;
      let bestErr = Infinity;
      for (let m = 0; m < 4; m++) {
        predict(m, recY.data, yPos, recY.stride, 16, hasAbove, hasLeft, preds, m * 256);
        const err = sse(srcY, ySrc, W, preds, m * 256, 16);
        if (err < bestErr) {
          bestErr = err;
          best = m;
        }
      }
      yModes[mb] = best;
      const pOff = best * 256;

      // Transform the 16 blocks; their DCs go through a second transform.
      for (let b = 0; b < 16; b++) {
        const bx = (b & 3) * 4;
        const by = (b >> 2) * 4;
        for (let r = 0; r < 4; r++) {
          const sp = ySrc + (by + r) * W + bx;
          const pp = pOff + (by + r) * 16 + bx;
          for (let c = 0; c < 4; c++) res[r * 4 + c] = srcY[sp + c] - preds[pp + c];
        }
        fdct(res, 0, yCoefs, b * 16);
        dcs[b] = yCoefs[b * 16];
      }
      fwht(dcs, y2);
      for (let n = 0; n < 16; n++) {
        const step = n === 0 ? y2Dc : y2Ac;
        const l = quant(y2[ZIGZAG[n]], step, n === 0 ? 0.5 : 0.42);
        levels[lv + n] = l;
        deq[ZIGZAG[n]] = l * step;
      }
      iwht(deq, dcs);

      for (let b = 0; b < 16; b++) {
        const bx = (b & 3) * 4;
        const by = (b >> 2) * 4;
        const base = lv + (1 + b) * 16;
        deq[0] = dcs[b];
        for (let n = 1; n < 16; n++) {
          const l = quant(yCoefs[b * 16 + ZIGZAG[n]], yAc, 0.36);
          levels[base + n] = l;
          deq[ZIGZAG[n]] = l * yAc;
        }
        idctAdd(deq, preds, pOff + by * 16 + bx, 16, recY.data, yPos + by * recY.stride + bx, recY.stride);
      }

      // --- Chroma: one mode for both planes.
      const cPos = (mby * 8 + 1) * recU.stride + mbx * 8 + 1;
      const cSrc = mby * 8 * cw + mbx * 8;
      best = 0;
      bestErr = Infinity;
      for (let m = 0; m < 4; m++) {
        predict(m, recU.data, cPos, recU.stride, 8, hasAbove, hasLeft, predsU, m * 64);
        predict(m, recV.data, cPos, recV.stride, 8, hasAbove, hasLeft, predsV, m * 64);
        const err = sse(srcU, cSrc, cw, predsU, m * 64, 8) + sse(srcV, cSrc, cw, predsV, m * 64, 8);
        if (err < bestErr) {
          bestErr = err;
          best = m;
        }
      }
      uvModes[mb] = best;
      codeChroma(srcU, recU, predsU, best * 64, mbx, mby, lv + 17 * 16);
      codeChroma(srcV, recV, predsV, best * 64, mbx, mby, lv + 21 * 16);

      let any = 0;
      for (let n = lv; n < lv + MB_COEFFS; n++) any |= levels[n];
      skip[mb] = any ? 0 : 1;
    }
  }

  tuning.inspect?.({
    y: recY.data,
    u: recU.data,
    v: recV.data,
    yStride: recY.stride,
    uvStride: recU.stride,
  });

  // --- Entropy coding -----------------------------------------------------

  let skipped = 0;
  for (let i = 0; i < mbCount; i++) skipped += skip[i];
  const useSkip = skipped > 0;

  const probs = Uint8Array.from(DEFAULT_COEFF_PROBS);
  /** Branch counts: [probability index * 2 + bit]. */
  const stats = new Uint32Array(probs.length * 2);
  const above = new Uint8Array(mbw * 9);
  const left = new Uint8Array(9);

  /**
   * Code one block's tokens (section 13). With `bw` unset it only counts
   * branches. Returns 1 if the block has any token before its end-of-block.
   */
  const codeBlock = (
    bw: BoolEncoder | null,
    base: number,
    type: number,
    first: number,
    ctx: number,
  ): number => {
    let last = 16;
    while (last > first && levels[base + last - 1] === 0) last--;

    let i = first;
    let p = ((type * 8 + BANDS[i]) * 3 + ctx) * 11;
    const emit = (node: number, bit: number): void => {
      if (bw) bw.put(probs[p + node], bit);
      else stats[(p + node) * 2 + bit]++;
    };

    if (last === first) {
      emit(0, 0);
      return 0;
    }
    emit(0, 1);
    for (;;) {
      const v = levels[base + i++];
      if (v === 0) {
        emit(1, 0);
        // No end-of-block check after a zero: go straight to the next token.
        p = ((type * 8 + BANDS[i]) * 3) * 11;
        continue;
      }
      emit(1, 1);
      const a = v < 0 ? -v : v;
      let next = 2;
      if (a === 1) {
        emit(2, 0);
        next = 1;
      } else {
        emit(2, 1);
        if (a <= 4) {
          emit(3, 0);
          if (a === 2) {
            emit(4, 0);
          } else {
            emit(4, 1);
            emit(5, a === 4 ? 1 : 0);
          }
        } else {
          emit(3, 1);
          let cat: number;
          let baseValue: number;
          if (a <= 10) {
            emit(6, 0);
            cat = a <= 6 ? 0 : 1;
            emit(7, cat);
            baseValue = cat ? 7 : 5;
          } else {
            emit(6, 1);
            if (a <= 34) {
              emit(8, 0);
              cat = a <= 18 ? 2 : 3;
              emit(9, cat - 2);
              baseValue = cat === 2 ? 11 : 19;
            } else {
              emit(8, 1);
              cat = a <= 66 ? 4 : 5;
              emit(10, cat - 4);
              baseValue = cat === 4 ? 35 : 67;
            }
          }
          if (bw) {
            const extra = a - baseValue;
            const cp = CAT_PROBS[cat];
            for (let k = 0; k < cp.length; k++) bw.put(cp[k], (extra >> (cp.length - 1 - k)) & 1);
          }
        }
      }
      if (bw) bw.put(128, v < 0 ? 1 : 0);
      if (i === 16) return 1;
      p = ((type * 8 + BANDS[i]) * 3 + next) * 11;
      if (i === last) {
        emit(0, 0);
        return 1;
      }
      emit(0, 1);
    }
  };

  /** Walk every macroblock's blocks in bitstream order. */
  const codeTokens = (bw: BoolEncoder | null): void => {
    above.fill(0);
    for (let mby = 0; mby < mbh; mby++) {
      left.fill(0);
      for (let mbx = 0; mbx < mbw; mbx++) {
        const mb = mby * mbw + mbx;
        const a = mbx * 9;
        if (useSkip && skip[mb]) {
          above.fill(0, a, a + 9);
          left.fill(0);
          continue;
        }
        const lv = mb * MB_COEFFS;
        above[a + 8] = left[8] = codeBlock(bw, lv, TYPE_Y2, 0, above[a + 8] + left[8]);
        for (let b = 0; b < 16; b++) {
          const bx = b & 3;
          const by = b >> 2;
          above[a + bx] = left[by] = codeBlock(
            bw,
            lv + (1 + b) * 16,
            TYPE_Y_AFTER_Y2,
            1,
            above[a + bx] + left[by],
          );
        }
        for (let plane = 0; plane < 2; plane++) {
          const c = 4 + plane * 2;
          for (let b = 0; b < 4; b++) {
            const bx = b & 1;
            const by = b >> 1;
            above[a + c + bx] = left[c + by] = codeBlock(
              bw,
              lv + (17 + plane * 4 + b) * 16,
              TYPE_CHROMA,
              0,
              above[a + c + bx] + left[c + by],
            );
          }
        }
      }
    }
  };

  // Pass 1: count branches, then decide which probabilities are worth sending.
  codeTokens(null);
  const cost = (prob: number, zeros: number, ones: number): number =>
    -zeros * Math.log2(prob / 256) - ones * Math.log2(1 - prob / 256);
  const updated = new Uint8Array(probs.length);
  for (let t = 0; t < probs.length; t++) {
    const zeros = stats[t * 2];
    const ones = stats[t * 2 + 1];
    const total = zeros + ones;
    if (!total) continue;
    const fresh = Math.min(255, Math.max(1, Math.round((zeros * 256) / total)));
    const flag = COEFF_UPDATE_PROBS[t];
    // Sending costs 8 bits plus the dearer "update" flag.
    const overhead = 8 - Math.log2(1 - flag / 256) + Math.log2(flag / 256);
    if (cost(probs[t], zeros, ones) - cost(fresh, zeros, ones) > overhead) {
      probs[t] = fresh;
      updated[t] = 1;
    }
  }

  // First partition: frame header (section 19.2) and per-macroblock modes.
  const head = new BoolEncoder(1024 + mbCount);
  head.literal(0, 1); // color_space
  head.literal(0, 1); // clamping_type: pixel values need clamping
  head.literal(0, 1); // segmentation_enabled
  head.literal(0, 1); // filter_type: normal loop filter
  const filterLevel = tuning.filterLevel ?? Math.min(63, Math.round(qi / 3));
  head.literal(filterLevel, 6);
  head.literal(0, 3); // sharpness_level
  head.literal(0, 1); // loop_filter_adj_enable
  head.literal(0, 2); // log2_nbr_of_dct_partitions: one token partition
  head.literal(qi, 7); // y_ac_qi
  head.literal(0, 5); // no quantizer deltas
  head.literal(0, 1); // refresh_entropy_probs
  for (let t = 0; t < probs.length; t++) {
    head.put(COEFF_UPDATE_PROBS[t], updated[t]);
    if (updated[t]) head.literal(probs[t], 8);
  }
  const probSkipFalse = Math.min(255, Math.max(1, Math.round((256 * (mbCount - skipped)) / mbCount)));
  head.literal(useSkip ? 1 : 0, 1); // mb_no_skip_coeff
  if (useSkip) head.literal(probSkipFalse, 8);
  for (let mb = 0; mb < mbCount; mb++) {
    if (useSkip) head.put(probSkipFalse, skip[mb]);
    // Key-frame luma mode tree (section 11.2); the first branch is "not B_PRED".
    const ym = yModes[mb];
    head.put(145, 1);
    head.put(156, ym >> 1);
    head.put(ym >> 1 ? 128 : 163, ym & 1);
    // Chroma mode tree (section 11.2): DC, V, H, TM.
    const um = uvModes[mb];
    head.put(142, um === DC_PRED ? 0 : 1);
    if (um !== DC_PRED) {
      head.put(114, um === V_PRED ? 0 : 1);
      if (um !== V_PRED) head.put(183, um === H_PRED ? 0 : 1);
    }
  }
  const first = head.finish();
  if (first.length >= 1 << 19) throw new RangeError('image is too large for one VP8 frame');

  // Pass 2: the tokens themselves.
  const tokens = new BoolEncoder(Math.max(4096, (mbCount * 64) | 0));
  codeTokens(tokens);
  const data = tokens.finish();

  // Frame tag and key-frame header (section 9.1).
  const frame = new Uint8Array(10 + first.length + data.length);
  const tag = (1 << 4) | (first.length << 5); // key frame, version 0, shown
  frame[0] = tag & 255;
  frame[1] = (tag >> 8) & 255;
  frame[2] = (tag >> 16) & 255;
  frame[3] = 0x9d;
  frame[4] = 0x01;
  frame[5] = 0x2a;
  frame[6] = width & 255;
  frame[7] = width >> 8;
  frame[8] = height & 255;
  frame[9] = height >> 8;
  frame.set(first, 10);
  frame.set(data, 10 + first.length);
  return frame;
}
