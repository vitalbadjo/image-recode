// Colours of HDR video for an SDR picture (GIF and WebP are sRGB), the same
// in every browser.
//
// HLG and PQ follow ITU-R BT.2100; their meeting point with SDR is the HDR
// reference white of ITU-R BT.2408, 203 cd/m² (75% of the HLG signal). Up to
// three quarters of it, light is kept as it is; above, up to 1000 cd/m²
// (lights, the sun, specular highlights) it is rolled off smoothly into the
// top of the range instead of being clipped, keeping the hue: the knee works
// on the largest of the three channels. White itself ends a little under
// the top, at about 241 of 255. BT.2020 colours outside sRGB are pulled in towards
// the grey of the same brightness.
//
// Where the decoded planes can be read (VideoFrame.copyTo), they are turned
// into colours here. Where they cannot (Chrome's hardware decoders give
// frames with no pixel format), the browser draws the frame with its own HDR
// curve, which puts the HLG peak, not the reference white, at SDR white: a
// picture about one stop darker. That curve is measured once on a grey ramp
// made in memory (a VideoFrame of known 10-bit values with the same colour
// space) and undone, channel by channel, before the steps above.

import type { Canvas } from '../gif/decode.ts';

export type Transfer = 'hlg' | 'pq';

/** H.273 transfer numbers: 18 is HLG (ARIB STD-B67), 16 is PQ (SMPTE ST 2084). */
export const hdrTransfer = (transfer: number | null | undefined): Transfer | null => (transfer === 18 ? 'hlg' : transfer === 16 ? 'pq' : null);

/** The same from WebCodecs' VideoColorSpace names. */
export const hdrTransferName = (name: string | null | undefined): Transfer | null => (name === 'hlg' ? 'hlg' : name === 'pq' ? 'pq' : null);

/** HDR reference white, cd/m². */
const WHITE = 203;
/** Nominal peak of an HLG display (BT.2100: system gamma 1.2 at 1000 cd/m²). */
const HLG_PEAK = 1000;
/** Where the roll-off starts, as a share of SDR white. */
const KNEE = 0.75;

const A = 0.17883277;
const B = 1 - 4 * A;
const C = 0.5 - A * Math.log(4 * A);

/** HLG signal → scene light, 0..1 (inverse OETF). */
const hlgScene = (e: number): number => (e <= 0.5 ? (e * e) / 3 : (Math.exp((e - C) / A) + B) / 12);

/** PQ signal → display light, cd/m² (EOTF). */
function pqNits(e: number): number {
  const m1 = 2610 / 16384;
  const m2 = (2523 / 4096) * 128;
  const c1 = 3424 / 4096;
  const c2 = (2413 / 4096) * 32;
  const c3 = (2392 / 4096) * 32;
  const p = Math.max(e, 0) ** (1 / m2);
  return 10000 * (Math.max(p - c1, 0) / (c2 - c3 * p)) ** (1 / m1);
}

/** Linear BT.2020 → linear BT.709 (sRGB primaries), both with a D65 white. */
const TO_709 = [1.6605, -0.5876, -0.0728, -0.1246, 1.1329, -0.0083, -0.0182, -0.1006, 1.1187];
/** And back. */
const TO_2020 = [0.6274, 0.3293, 0.0433, 0.0691, 0.9195, 0.0114, 0.0164, 0.088, 0.8956];

/** Steps of the tables over 0..1. */
const STEPS = 4096;

const index = (v: number): number => (v <= 0 ? 0 : v >= 1 ? STEPS : (v * STEPS + 0.5) | 0);
/** For tables over linear light: steps evenly spaced in its square root, fine in the shadows. */
const root = (v: number): number => (v <= 0 ? 0 : v >= 1 ? STEPS : (Math.sqrt(v) * STEPS + 0.5) | 0);

interface Tables {
  /** Signal → linear light where SDR white is 1 (HLG: scene light, before the OOTF). */
  light: Float32Array;
  /** HLG only: Ys → Ys^(γ−1) · peak / white, the OOTF's gain. */
  gain: Float32Array | null;
}

const cache = new Map<Transfer, Tables>();

function tables(transfer: Transfer): Tables {
  let t = cache.get(transfer);
  if (t) return t;
  const light = new Float32Array(STEPS + 1);
  let gain: Float32Array | null = null;
  if (transfer === 'hlg') {
    gain = new Float32Array(STEPS + 1);
    for (let i = 0; i <= STEPS; i++) {
      light[i] = hlgScene(i / STEPS);
      gain[i] = ((Math.max(i / STEPS, 1e-6) ** 0.2) * HLG_PEAK) / WHITE;
    }
  } else {
    for (let i = 0; i <= STEPS; i++) light[i] = pqNits(i / STEPS) / WHITE;
  }
  t = { light, gain };
  cache.set(transfer, t);
  return t;
}

/** Linear 0..1 → sRGB 0..255, by `root`. */
const SRGB = new Uint8Array(STEPS + 1);
for (let i = 0; i <= STEPS; i++) {
  const v = (i / STEPS) ** 2;
  SRGB[i] = Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
}

/** Brightest light kept apart, as a share of SDR white: an HLG display's 1000 cd/m², the usual top of PQ masters. */
const TOP = HLG_PEAK / WHITE;
/** Slope of the roll-off at the knee, as it leaves the straight line. */
const BEND = (TOP - KNEE) / (1 - KNEE);

/** The roll-off: 1:1 below the knee, then a curve that meets 1 at TOP (a·t / (1 + (a − 1)·t), level at the knee). */
function roll(m: number): number {
  if (m <= KNEE) return m;
  const t = Math.min(1, (m - KNEE) / (TOP - KNEE));
  return KNEE + ((1 - KNEE) * BEND * t) / (1 + (BEND - 1) * t);
}

/** BT.2020 R'G'B' signals (0..1) → one sRGB pixel. */
function pixel(r: number, g: number, b: number, t: Tables): number {
  let R = t.light[index(r)];
  let G = t.light[index(g)];
  let Bl = t.light[index(b)];
  if (t.gain) {
    // The OOTF: display light from the scene light's brightness, BT.2020 weights.
    const k = t.gain[index(0.2627 * R + 0.678 * G + 0.0593 * Bl)];
    R *= k;
    G *= k;
    Bl *= k;
  }
  let r7 = TO_709[0] * R + TO_709[1] * G + TO_709[2] * Bl;
  let g7 = TO_709[3] * R + TO_709[4] * G + TO_709[5] * Bl;
  let b7 = TO_709[6] * R + TO_709[7] * G + TO_709[8] * Bl;
  // Out of gamut: towards the grey of the same brightness until no channel is negative.
  const low = Math.min(r7, g7, b7);
  if (low < 0) {
    const luma = Math.max(0, 0.2126 * r7 + 0.7152 * g7 + 0.0722 * b7);
    const s = luma / (luma - low);
    r7 = luma + (r7 - luma) * s;
    g7 = luma + (g7 - luma) * s;
    b7 = luma + (b7 - luma) * s;
  }
  const m = Math.max(r7, g7, b7);
  if (m > KNEE) {
    const k = roll(m) / m;
    r7 *= k;
    g7 *= k;
    b7 *= k;
  }
  return (SRGB[root(r7)] | (SRGB[root(g7)] << 8) | (SRGB[root(b7)] << 16) | 0xff000000) >>> 0;
}

/** Planes of a decoded frame, as WebCodecs' VideoFrame.copyTo lays them out. */
export interface Planes {
  /** WebCodecs pixel format: I420, I420P10, I420P12, I422, I422P10, I444, I444P10, NV12, and the same with A. */
  format: string;
  data: Uint8Array;
  layout: { offset: number; stride: number }[];
  width: number;
  height: number;
  fullRange: boolean;
}

/** Whether `convertPlanes` reads this pixel format. */
export const readsFormat = (format: string | null): boolean => format !== null && /^(I420|I422|I444)A?(P10|P12)?$|^NV12$/.test(format);

/**
 * An HDR frame (BT.2020 YCbCr, HLG or PQ) as an sRGB picture `factor` times
 * smaller on each side (averaged blocks), for the resize that follows.
 */
export function convertPlanes(planes: Planes, transfer: Transfer, factor: number): { canvas: Canvas; width: number; height: number } {
  const { format, data, layout, width, height, fullRange } = planes;
  const deep = /P1[02]/.test(format);
  const top = deep ? (format.includes('P12') ? 4095 : 1023) : 255;
  const nv12 = format === 'NV12';
  const sx = format.startsWith('I444') ? 0 : 1;
  const sy = format.startsWith('I420') || nv12 ? 1 : 0;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const size = deep ? 2 : 1;
  const sample = deep ? (at: number): number => view.getUint16(at, true) : (at: number): number => data[at];
  // Narrow range: Y 16..235 and C 16..240 at 8 bits, scaled for more.
  const scale = (top + 1) / 256;
  const yOff = fullRange ? 0 : 16 * scale;
  const ySpan = fullRange ? top : 219 * scale;
  const cSpan = fullRange ? top : 224 * scale;
  const cMid = 128 * scale;

  const t = tables(transfer);
  const outW = Math.max(1, Math.floor(width / factor));
  const outH = Math.max(1, Math.floor(height / factor));
  const canvas = new Uint32Array(outW * outH);
  const yPlane = layout[0];
  const uPlane = layout[1];
  const vPlane = nv12 ? layout[1] : layout[2];
  const cw = (width + sx) >> sx;
  const ch = (height + sy) >> sy;
  for (let oy = 0, o = 0; oy < outH; oy++) {
    const y0 = oy * factor;
    const cy0 = y0 >> sy;
    const cy1 = Math.min(ch, Math.max(cy0 + 1, (y0 + factor) >> sy));
    for (let ox = 0; ox < outW; ox++, o++) {
      const x0 = ox * factor;
      let ys = 0;
      for (let y = y0; y < y0 + factor; y++) {
        const row = yPlane.offset + y * yPlane.stride;
        for (let x = x0; x < x0 + factor; x++) ys += sample(row + x * size);
      }
      const cx0 = x0 >> sx;
      const cx1 = Math.min(cw, Math.max(cx0 + 1, (x0 + factor) >> sx));
      let us = 0;
      let vs = 0;
      for (let y = cy0; y < cy1; y++) {
        for (let x = cx0; x < cx1; x++) {
          if (nv12) {
            const at = uPlane.offset + y * uPlane.stride + x * 2;
            us += data[at];
            vs += data[at + 1];
          } else {
            us += sample(uPlane.offset + y * uPlane.stride + x * size);
            vs += sample(vPlane.offset + y * vPlane.stride + x * size);
          }
        }
      }
      const n = (cy1 - cy0) * (cx1 - cx0);
      const Y = (ys / (factor * factor) - yOff) / ySpan;
      const Cb = (us / n - cMid) / cSpan;
      const Cr = (vs / n - cMid) / cSpan;
      // BT.2020 non-constant luminance: Kr 0.2627, Kb 0.0593.
      canvas[o] = pixel(Y + 1.4746 * Cr, Y - 0.16455 * Cb - 0.57135 * Cr, Y + 1.8814 * Cb, t);
    }
  }
  return { canvas, width: outW, height: outH };
}

/** What a browser's drawing gives for a grey of each signal, and back. */
export interface Curve {
  /** Linear light the browser gives (0..1 in its linear sRGB, by `root`) → the signal, 0..1. */
  signal: Float32Array;
}

/** Grey levels of the measured ramp. */
const LEVELS = 256;

/**
 * The 10-bit grey ramp, narrow range, as I420P10 planes, `LEVELS` wide and
 * 2 high: the frame the browser's curve is measured on.
 */
export function rampPlanes(): Uint8Array {
  const w = LEVELS;
  const y = new Uint16Array(w * 2);
  const c = new Uint16Array(w / 2).fill(512);
  for (let x = 0; x < w; x++) y[x] = y[w + x] = Math.round(64 + (876 * x) / (w - 1));
  const out = new Uint8Array(y.byteLength + 2 * c.byteLength);
  out.set(new Uint8Array(y.buffer), 0);
  out.set(new Uint8Array(c.buffer), y.byteLength);
  out.set(new Uint8Array(c.buffer), y.byteLength + c.byteLength);
  return out;
}

export const RAMP_WIDTH = LEVELS;

/**
 * The curve from what the browser drew for the ramp: `drawn` is one row of
 * linear values (the green channel), one per level. Null when it does not
 * rise, which leaves nothing to undo.
 */
export function measureCurve(drawn: ArrayLike<number>): Curve | null {
  const levels: number[] = [];
  for (let i = 0; i < LEVELS; i++) levels.push(Math.max(0, Number(drawn[i])));
  if (!(levels[LEVELS - 1] > levels[0] + 0.1)) return null;
  // Make it rise: a level never below the one before.
  for (let i = 1; i < LEVELS; i++) if (levels[i] < levels[i - 1]) levels[i] = levels[i - 1];
  const signal = new Float32Array(STEPS + 1);
  for (let k = 0, i = 0; k <= STEPS; k++) {
    const v = (k / STEPS) ** 2;
    while (i < LEVELS - 1 && levels[i + 1] < v) i++;
    if (i >= LEVELS - 1 || v >= levels[LEVELS - 1]) {
      signal[k] = 1;
      continue;
    }
    const lo = levels[i];
    const hi = levels[i + 1];
    const f = hi > lo ? Math.min(1, Math.max(0, (v - lo) / (hi - lo))) : 0;
    signal[k] = (i + f) / (LEVELS - 1);
  }
  return { signal };
}

/**
 * A picture the browser drew in linear sRGB (`linear`: RGBA, 0..1, from a
 * float16 canvas, or `bytes` from an ordinary sRGB canvas) turned into this
 * library's colours: the browser's curve undone, then the steps above.
 */
export function undoCurve(source: ArrayLike<number>, float: boolean, count: number, curve: Curve, transfer: Transfer): Canvas {
  const t = tables(transfer);
  const out = new Uint32Array(count);
  const toLinear = float ? null : SRGB_TO_LINEAR;
  const { signal } = curve;
  for (let p = 0, i = 0; p < count; p++, i += 4) {
    let r = Number(source[i]);
    let g = Number(source[i + 1]);
    let b = Number(source[i + 2]);
    if (toLinear) {
      r = toLinear[r];
      g = toLinear[g];
      b = toLinear[b];
    }
    // Back to BT.2020, where the browser's curve was measured on greys.
    const R = TO_2020[0] * r + TO_2020[1] * g + TO_2020[2] * b;
    const G = TO_2020[3] * r + TO_2020[4] * g + TO_2020[5] * b;
    const Bl = TO_2020[6] * r + TO_2020[7] * g + TO_2020[8] * b;
    out[p] = pixel(signal[root(R)], signal[root(G)], signal[root(Bl)], t);
  }
  return out;
}

const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const v = i / 255;
  SRGB_TO_LINEAR[i] = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}
