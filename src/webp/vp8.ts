// Lossy VP8 key-frame encoder, written from RFC 6386.
//
// What it does, in order:
//   1. RGB -> YUV 4:2:0, padded to whole 16x16 macroblocks.
//   2. For every macroblock: pick intra prediction modes, transform the
//      residual (DCT, plus a Walsh-Hadamard pass over the 16 luma DCs),
//      quantize, and rebuild the pixels exactly as a decoder will, because the
//      next macroblock predicts from them.
//   3. Count how often each branch of the token tree is taken, send better
//      token probabilities where that pays off, then write the tokens.
//
// Luma is predicted either as one 16x16 block or as sixteen 4x4 blocks with
// ten modes each, whichever costs less for the macroblock.
//
// Deliberately left out: segments, several token partitions and a full
// rate-distortion search over coefficients.

import { BoolEncoder } from './boolenc.ts';
import { AC_Q, COEFF_UPDATE_PROBS, DC_Q, DEFAULT_COEFF_PROBS, KF_BMODE_PROBS } from './tables.ts';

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
const TYPE_Y_WITH_DC = 3;

/** 25 blocks per macroblock: Y2, 16 luma, 4 U, 4 V; 16 coefficients each. */
const MB_COEFFS = 25 * 16;

/** VP8 stores width and height in 14 bits. */
export const MAX_DIMENSION = 16383;

export interface Vp8Tuning {
  /** Quantizer index 0..127; overrides the quality mapping. */
  qIndex?: number;
  /** Loop filter level 0..63; overrides the default. */
  filterLevel?: number;
  /** Benchmarks only: code every macroblock with 16x16 prediction, as the first version did. */
  only16x16?: boolean;
  /** Tests only: the size the first partition has to stay under; the format's limit by default. */
  firstPartitionLimit?: number;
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
    /** How many 4x4 blocks were coded with each of the ten subblock modes. */
    modes4x4: Uint32Array;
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
// 4x4 luma prediction (section 12.3)

/**
 * The path of each subblock mode through the mode tree of section 11.2, as
 * pairs (probability index, bit). Modes: 0 DC, 1 TM, 2 VE, 3 HE, 4 LD, 5 RD,
 * 6 VR, 7 VL, 8 HD, 9 HU.
 */
const BMODE_PATHS = [
  [0, 0],
  [0, 1, 1, 0],
  [0, 1, 1, 1, 2, 0],
  [0, 1, 1, 1, 2, 1, 3, 0, 4, 0],
  [0, 1, 1, 1, 2, 1, 3, 1, 6, 0],
  [0, 1, 1, 1, 2, 1, 3, 0, 4, 1, 5, 0],
  [0, 1, 1, 1, 2, 1, 3, 0, 4, 1, 5, 1],
  [0, 1, 1, 1, 2, 1, 3, 1, 6, 1, 7, 0],
  [0, 1, 1, 1, 2, 1, 3, 1, 6, 1, 7, 1, 8, 0],
  [0, 1, 1, 1, 2, 1, 3, 1, 6, 1, 7, 1, 8, 1],
];

/** Bits each subblock mode costs, by the modes above and to the left: [above][left][mode]. */
let bmodeBits: Float32Array | undefined;
function bmodeCosts(): Float32Array {
  if (bmodeBits) return bmodeBits;
  bmodeBits = new Float32Array(1000);
  for (let ctx = 0; ctx < 100; ctx++) {
    for (let m = 0; m < 10; m++) {
      const path = BMODE_PATHS[m];
      let bits = 0;
      for (let k = 0; k < path.length; k += 2) {
        const p = KF_BMODE_PROBS[ctx * 9 + path[k]] / 256;
        bits -= Math.log2(path[k + 1] ? 1 - p : p);
      }
      bmodeBits[ctx * 10 + m] = bits;
    }
  }
  return bmodeBits;
}

/**
 * All ten predictions of one 4x4 block, 16 bytes each, into `out`.
 * `e` holds the 13 edge pixels: e[0..3] the left column from the bottom up,
 * e[4] the corner, e[5..12] the row above and above-right.
 */
function predict4(e: Uint8Array, out: Uint8Array): void {
  const l3 = e[0];
  const l2 = e[1];
  const l1 = e[2];
  const l0 = e[3];
  const p = e[4];
  const a0 = e[5];
  const a1 = e[6];
  const a2 = e[7];
  const a3 = e[8];
  const a4 = e[9];
  const a5 = e[10];
  const a6 = e[11];
  const a7 = e[12];
  // Three-pixel averages along the edge, from the bottom of the left column
  // to the end of the row above, and two-pixel averages between neighbours.
  const s1 = (l3 + 2 * l2 + l1 + 2) >> 2;
  const s2 = (l2 + 2 * l1 + l0 + 2) >> 2;
  const s3 = (l1 + 2 * l0 + p + 2) >> 2;
  const s4 = (l0 + 2 * p + a0 + 2) >> 2;
  const s5 = (p + 2 * a0 + a1 + 2) >> 2;
  const s6 = (a0 + 2 * a1 + a2 + 2) >> 2;
  const s7 = (a1 + 2 * a2 + a3 + 2) >> 2;
  const s8 = (a2 + 2 * a3 + a4 + 2) >> 2;
  const s9 = (a3 + 2 * a4 + a5 + 2) >> 2;
  const s10 = (a4 + 2 * a5 + a6 + 2) >> 2;
  const s11 = (a5 + 2 * a6 + a7 + 2) >> 2;
  const s12 = (a6 + 3 * a7 + 2) >> 2;
  const h0 = (l3 + l2 + 1) >> 1;
  const h1 = (l2 + l1 + 1) >> 1;
  const h2 = (l1 + l0 + 1) >> 1;
  const h3 = (l0 + p + 1) >> 1;
  const h4 = (p + a0 + 1) >> 1;
  const h5 = (a0 + a1 + 1) >> 1;
  const h6 = (a1 + a2 + 1) >> 1;
  const h7 = (a2 + a3 + 1) >> 1;
  const h8 = (a3 + a4 + 1) >> 1;
  const bottom = (l2 + 3 * l3 + 2) >> 2;

  // 0 DC
  out.fill((l0 + l1 + l2 + l3 + a0 + a1 + a2 + a3 + 4) >> 3, 0, 16);
  // 1 TM: left + above - corner
  for (let r = 0; r < 4; r++) {
    const d = e[3 - r] - p;
    const o = 16 + r * 4;
    out[o] = clamp255(d + a0);
    out[o + 1] = clamp255(d + a1);
    out[o + 2] = clamp255(d + a2);
    out[o + 3] = clamp255(d + a3);
  }
  // 2 VE: the smoothed row above, repeated; 3 HE: the smoothed left column.
  for (let r = 0; r < 4; r++) {
    const o = 32 + r * 4;
    out[o] = s5;
    out[o + 1] = s6;
    out[o + 2] = s7;
    out[o + 3] = s8;
  }
  out.fill(s3, 48, 52);
  out.fill(s2, 52, 56);
  out.fill(s1, 56, 60);
  out.fill(bottom, 60, 64);
  // Modes 4..9, sixteen values each, written row by row.
  // prettier-ignore
  {
    // 4 LD: 45 degrees down-left, from the row above
    out[64] = s6; out[65] = s7; out[66] = s8; out[67] = s9; out[68] = s7; out[69] = s8; out[70] = s9; out[71] = s10;
    out[72] = s8; out[73] = s9; out[74] = s10; out[75] = s11; out[76] = s9; out[77] = s10; out[78] = s11; out[79] = s12;
    // 5 RD: 45 degrees down-right, along the whole edge
    out[80] = s4; out[81] = s5; out[82] = s6; out[83] = s7; out[84] = s3; out[85] = s4; out[86] = s5; out[87] = s6;
    out[88] = s2; out[89] = s3; out[90] = s4; out[91] = s5; out[92] = s1; out[93] = s2; out[94] = s3; out[95] = s4;
    // 6 VR: steep, down-right
    out[96] = h4; out[97] = h5; out[98] = h6; out[99] = h7; out[100] = s4; out[101] = s5; out[102] = s6; out[103] = s7;
    out[104] = s3; out[105] = h4; out[106] = h5; out[107] = h6; out[108] = s2; out[109] = s4; out[110] = s5; out[111] = s6;
    // 7 VL: steep, down-left
    out[112] = h5; out[113] = h6; out[114] = h7; out[115] = h8; out[116] = s6; out[117] = s7; out[118] = s8; out[119] = s9;
    out[120] = h6; out[121] = h7; out[122] = h8; out[123] = s10; out[124] = s7; out[125] = s8; out[126] = s9; out[127] = s11;
    // 8 HD: shallow, down-right
    out[128] = h3; out[129] = s4; out[130] = s5; out[131] = s6; out[132] = h2; out[133] = s3; out[134] = h3; out[135] = s4;
    out[136] = h1; out[137] = s2; out[138] = h2; out[139] = s3; out[140] = h0; out[141] = s1; out[142] = h1; out[143] = s2;
    // 9 HU: shallow, up-right, from the left column
    out[144] = h2; out[145] = s2; out[146] = h1; out[147] = s1; out[148] = h1; out[149] = s1; out[150] = h0; out[151] = bottom;
    out[152] = h0; out[153] = bottom; out[154] = l3; out[155] = l3; out[156] = l3; out[157] = l3; out[158] = l3; out[159] = l3;
  }
}

function countModes(isI4: Uint8Array, bModes: Uint8Array): Uint32Array {
  const counts = new Uint32Array(10);
  for (let mb = 0; mb < isI4.length; mb++) {
    if (isI4[mb]) for (let b = 0; b < 16; b++) counts[bModes[mb * 16 + b]]++;
  }
  return counts;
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
  // The second-order (Y2) block of a 16x16 macroblock gets a somewhat coarser
  // step than the format's default: measured against luma and RGB error it
  // saves more bits than it costs. Kept small at fine quantizers, where
  // smooth gradients would start to show it.
  const y2Delta = Math.min(6, Math.round(qi / 5));
  const y2Index = Math.min(127, qi + y2Delta);
  const yAc = AC_Q[qi];
  const yDc = DC_Q[qi];
  const y2Dc = DC_Q[y2Index] * 2;
  const y2Ac = Math.max(8, ((AC_Q[y2Index] * 155) / 100) | 0);
  const uvDc = Math.min(132, DC_Q[qi]);
  const uvAc = AC_Q[qi];
  const BIAS_AC = 0.36;
  const BIAS_Y2 = 0.42;
  const BIAS_UV = 0.36;

  const recY = borderedPlane(W, mbh * 16);
  const recU = borderedPlane(cw, mbh * 8);
  const recV = borderedPlane(cw, mbh * 8);

  const mbCount = mbw * mbh;
  /** Quantized coefficients in scan order, MB_COEFFS per macroblock. */
  const levels = new Int16Array(mbCount * MB_COEFFS);
  const yModes = new Uint8Array(mbCount);
  const uvModes = new Uint8Array(mbCount);
  const skip = new Uint8Array(mbCount);
  /** 1 for macroblocks whose luma is predicted in 4x4 blocks, and those blocks' modes. */
  const isI4 = new Uint8Array(mbCount);
  const bModes = new Uint8Array(mbCount * 16);
  /** Modes of the subblocks above and to the left, for the cost of coding a mode. */
  const aboveModes = new Uint8Array(mbw * 4);
  const leftModes = new Uint8Array(4);
  const IMPLIED = [0, 2, 3, 1]; // 16x16 DC, V, H, TM seen as subblock modes
  const modeBits = bmodeCosts();
  const edge = new Uint8Array(13);
  const preds4 = new Uint8Array(160);
  const saved16 = new Uint8Array(256);
  const levels4 = new Int16Array(256);
  const modes4 = new Uint8Array(16);
  const src4 = new Int16Array(16);
  /** Weight of one bit against squared error when the two luma codings are compared. */
  const LAMBDA = 0.1 * yAc * yAc;
  /** The 16x16 coding is tried only if its prediction error is below this multiple of the 4x4 one. */
  const K16 = 1.5;
  /** Below this prediction error a macroblock is flat enough for 16x16 without trying 4x4. */
  const FLAT = 4 * yAc * yAc;

  /** A rough count of the bits a block of quantized coefficients costs. */
  const blockBits = (arr: Int16Array, base: number, first: number): number => {
    let last = 16;
    while (last > first && arr[base + last - 1] === 0) last--;
    if (last === first) return 0.4;
    let bits = 1.5;
    for (let i = first; i < last; i++) {
      const v = arr[base + i];
      const a = v < 0 ? -v : v;
      bits += a === 0 ? 0.8 : a === 1 ? 3 : a === 2 ? 5 : a <= 4 ? 6.5 : 7 + 2 * Math.log2(a);
    }
    return bits;
  };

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
        const l = quant(coef[ZIGZAG[n]], step, n === 0 ? 0.5 : BIAS_UV);
        levels[base + n] = l;
        deq[ZIGZAG[n]] = l * step;
      }
      const pos = (mby * 8 + by + 1) * rec.stride + mbx * 8 + bx + 1;
      idctAdd(deq, pred, predOff + by * 8 + bx, 8, rec.data, pos, rec.stride);
    }
  };

  /** Code the luma of a macroblock as one 16x16 prediction; returns distortion plus weighted bits if asked. */
  const code16 = (lv: number, yPos: number, ySrc: number, pOff: number, wantCost: boolean): number => {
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
      const l = quant(y2[ZIGZAG[n]], step, n === 0 ? 0.5 : BIAS_Y2);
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
        const l = quant(yCoefs[b * 16 + ZIGZAG[n]], yAc, BIAS_AC);
        levels[base + n] = l;
        deq[ZIGZAG[n]] = l * yAc;
      }
      idctAdd(deq, preds, pOff + by * 16 + bx, 16, recY.data, yPos + by * recY.stride + bx, recY.stride);
    }
    if (!wantCost) return 0;
    let bits = 2 + blockBits(levels, lv, 0);
    for (let b = 0; b < 16; b++) bits += blockBits(levels, lv + (1 + b) * 16, 1);
    let dist = 0;
    for (let r = 0; r < 16; r++) {
      const rp = yPos + r * recY.stride;
      const sp = ySrc + r * W;
      for (let c = 0; c < 16; c++) {
        const d = srcY[sp + c] - recY.data[rp + c];
        dist += d * d;
      }
    }
    return dist + LAMBDA * bits;
  };

  for (let mby = 0; mby < mbh; mby++) {
    leftModes.fill(0);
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

      // --- Sixteen separately predicted 4x4 blocks, or one 16x16 prediction?
      // The 4x4 version is coded first, in place, because each block predicts
      // from the ones before it. The 16x16 version is tried only where its
      // prediction is not clearly worse, and in flat areas it is the only one.
      let use4 = false;
      if (tuning.only16x16 || bestErr < FLAT) {
        code16(lv, yPos, ySrc, pOff, false);
      } else {
        let total4 = LAMBDA * 0.5;
        let predErr4 = 0;
        // The four pixels above and to the right of the macroblock, shared by
        // the whole right column of blocks.
        const top = yPos - recY.stride;
        const tr0 = mby === 0 ? 127 : mbx === mbw - 1 ? recY.data[top + 15] : -1;
        for (let b = 0; b < 16; b++) {
          const bx = b & 3;
          const by = b >> 2;
          const pos = yPos + by * 4 * recY.stride + bx * 4;
          const src = ySrc + by * 4 * W + bx * 4;
          for (let i = 0; i < 4; i++) edge[i] = recY.data[pos + (3 - i) * recY.stride - 1];
          const up = pos - recY.stride;
          for (let i = 0; i < 5; i++) edge[4 + i] = recY.data[up - 1 + i];
          for (let i = 0; i < 4; i++) {
            edge[9 + i] = bx < 3 ? recY.data[up + 4 + i] : tr0 >= 0 ? tr0 : recY.data[top + 16 + i];
          }
          predict4(edge, preds4);
          for (let r = 0; r < 4; r++) {
            const sp = src + r * W;
            src4[r * 4] = srcY[sp];
            src4[r * 4 + 1] = srcY[sp + 1];
            src4[r * 4 + 2] = srcY[sp + 2];
            src4[r * 4 + 3] = srcY[sp + 3];
          }
          const ctx = (by ? modes4[b - 4] : aboveModes[mbx * 4 + bx]) * 10 + (bx ? modes4[b - 1] : leftModes[by]);
          let bestMode = 0;
          let bestCost = Infinity;
          for (let m = 0; m < 10; m++) {
            let err = 0;
            const po = m * 16;
            for (let i = 0; i < 16; i++) {
              const d = src4[i] - preds4[po + i];
              err += d * d;
            }
            const cost = err + LAMBDA * modeBits[ctx * 10 + m];
            if (cost < bestCost) {
              bestCost = cost;
              bestMode = m;
            }
          }
          modes4[b] = bestMode;
          predErr4 += bestCost;
          const po = bestMode * 16;
          for (let i = 0; i < 16; i++) res[i] = src4[i] - preds4[po + i];
          fdct(res, 0, coef, 0);
          for (let n = 0; n < 16; n++) {
            const step = n === 0 ? yDc : yAc;
            const l = quant(coef[ZIGZAG[n]], step, n === 0 ? 0.5 : BIAS_AC);
            levels4[b * 16 + n] = l;
            deq[ZIGZAG[n]] = l * step;
          }
          idctAdd(deq, preds4, po, 4, recY.data, pos, recY.stride);
          let dist = 0;
          for (let r = 0; r < 4; r++) {
            const rp = pos + r * recY.stride;
            for (let c = 0; c < 4; c++) {
              const d = src4[r * 4 + c] - recY.data[rp + c];
              dist += d * d;
            }
          }
          total4 += dist + LAMBDA * (modeBits[ctx * 10 + bestMode] + blockBits(levels4, b * 16, 0));
        }
        use4 = true;
        if (bestErr < K16 * predErr4) {
          for (let r = 0; r < 16; r++) {
            const rp = yPos + r * recY.stride;
            saved16.set(recY.data.subarray(rp, rp + 16), r * 16);
          }
          if (code16(lv, yPos, ySrc, pOff, true) <= total4) {
            use4 = false;
          } else {
            for (let r = 0; r < 16; r++) recY.data.set(saved16.subarray(r * 16, r * 16 + 16), yPos + r * recY.stride);
          }
        }
      }
      if (use4) {
        isI4[mb] = 1;
        bModes.set(modes4, mb * 16);
        levels.fill(0, lv, lv + 16);
        levels.set(levels4, lv + 16);
        for (let i = 0; i < 4; i++) {
          aboveModes[mbx * 4 + i] = modes4[12 + i];
          leftModes[i] = modes4[i * 4 + 3];
        }
      } else {
        const implied = IMPLIED[yModes[mb]];
        aboveModes.fill(implied, mbx * 4, mbx * 4 + 4);
        leftModes.fill(implied);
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
    modes4x4: countModes(isI4, bModes),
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
        // A macroblock without a Y2 block leaves the Y2 context as it was.
        const i4 = isI4[mb];
        if (useSkip && skip[mb]) {
          above.fill(0, a, a + (i4 ? 8 : 9));
          left.fill(0, 0, i4 ? 8 : 9);
          continue;
        }
        const lv = mb * MB_COEFFS;
        if (!i4) above[a + 8] = left[8] = codeBlock(bw, lv, TYPE_Y2, 0, above[a + 8] + left[8]);
        for (let b = 0; b < 16; b++) {
          const bx = b & 3;
          const by = b >> 2;
          above[a + bx] = left[by] = codeBlock(
            bw,
            lv + (1 + b) * 16,
            i4 ? TYPE_Y_WITH_DC : TYPE_Y_AFTER_Y2,
            i4 ? 0 : 1,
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
  const head = new BoolEncoder(2048 + mbCount * 20);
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
  // Quantizer deltas (section 9.6), each a flag, then 4 bits of magnitude and a sign:
  // y_dc, y2_dc, y2_ac, uv_dc, uv_ac. Only the two Y2 ones are used.
  for (let k = 0; k < 5; k++) {
    const d = k === 1 || k === 2 ? y2Delta : 0;
    head.literal(d ? 1 : 0, 1);
    if (d) {
      head.literal(d, 4);
      head.literal(0, 1); // positive
    }
  }
  head.literal(0, 1); // refresh_entropy_probs
  for (let t = 0; t < probs.length; t++) {
    head.put(COEFF_UPDATE_PROBS[t], updated[t]);
    if (updated[t]) head.literal(probs[t], 8);
  }
  const probSkipFalse = Math.min(255, Math.max(1, Math.round((256 * (mbCount - skipped)) / mbCount)));
  head.literal(useSkip ? 1 : 0, 1); // mb_no_skip_coeff
  if (useSkip) head.literal(probSkipFalse, 8);
  aboveModes.fill(0);
  for (let mb = 0; mb < mbCount; mb++) {
    const mbx = mb % mbw;
    if (mbx === 0) leftModes.fill(0);
    if (useSkip) head.put(probSkipFalse, skip[mb]);
    // Key-frame luma mode tree (section 11.2); the first branch is "4x4 blocks or not".
    const ym = yModes[mb];
    if (isI4[mb]) {
      head.put(145, 0);
      // Sixteen subblock modes, each coded by the modes above and to its left (section 11.3).
      for (let b = 0; b < 16; b++) {
        const m = bModes[mb * 16 + b];
        const ctx = aboveModes[mbx * 4 + (b & 3)] * 10 + leftModes[b >> 2];
        const path = BMODE_PATHS[m];
        for (let k = 0; k < path.length; k += 2) head.put(KF_BMODE_PROBS[ctx * 9 + path[k]], path[k + 1]);
        aboveModes[mbx * 4 + (b & 3)] = leftModes[b >> 2] = m;
      }
    } else {
      head.put(145, 1);
      head.put(156, ym >> 1);
      head.put(ym >> 1 ? 128 : 163, ym & 1);
      aboveModes.fill(IMPLIED[ym], mbx * 4, mbx * 4 + 4);
      leftModes.fill(IMPLIED[ym]);
    }
    // Chroma mode tree (section 11.2): DC, V, H, TM.
    const um = uvModes[mb];
    head.put(142, um === DC_PRED ? 0 : 1);
    if (um !== DC_PRED) {
      head.put(114, um === V_PRED ? 0 : 1);
      if (um !== V_PRED) head.put(183, um === H_PRED ? 0 : 1);
    }
  }
  const first = head.finish();
  if (first.length >= (tuning.firstPartitionLimit ?? 1 << 19)) {
    // The frame header has 19 bits for the size of this partition, and it holds
    // the prediction mode of every block. With 4x4 prediction a detailed
    // picture of some tens of megapixels does not fit; one mode per macroblock does.
    if (tuning.only16x16) throw new RangeError('image is too large for one VP8 frame');
    return encodeVp8(rgba, width, height, quality, { ...tuning, only16x16: true });
  }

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
