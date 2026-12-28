// Animated WebP (RFC 9649, section 2.7): a VP8X header, an ANIM chunk and
// one ANMF chunk per frame. A frame holds only the rectangle that changed;
// inside it, pixels that stay are transparent and the frame is blended over
// the canvas. Where a pixel has to turn transparent, or is only partly
// transparent, the frame replaces the rectangle instead of blending. Each
// frame is stored as the smallest of lossy VP8 (with an exact alpha plane),
// lossless VP8L as above, and lossless VP8L of the whole rectangle replacing
// it (shorter for scrolling text, whose rows repeat inside the frame).

import { encodeAlpha } from '../webp/alpha.ts';
import { fillTransparent, riff } from '../webp/encode.ts';
import { encodeVp8 } from '../webp/vp8.ts';
import type { Canvas } from './decode.ts';
import { encodeVp8l } from './vp8l.ts';
import { distance, flat } from './write.ts';

/** Pixels that differ from both the one on the left and the one above: a cheap measure of what LZ77 has to spell out. */
function unpredicted(pixels: Uint32Array, width: number): number {
  let count = 0;
  for (let i = 1; i < pixels.length; i++) if (pixels[i] !== pixels[i - 1] && (i < width || pixels[i] !== pixels[i - width])) count++;
  return count;
}

const bytes3 = (n: number): number[] => [n & 255, (n >> 8) & 255, (n >> 16) & 255];

/** Longest time one frame can show, in milliseconds (24 bits). */
const MAX_DURATION = 0xffffff;

export interface WebpAnimOptions {
  width: number;
  height: number;
  /** 0 plays forever. */
  loops: number;
  /** 0..100; 100 stores every frame without loss. */
  quality: number;
  /** Colour error below which a pixel counts as unchanged (see `distance`); used below quality 100. */
  tolerance: number;
}

export interface Frame {
  x: number;
  y: number;
  width: number;
  height: number;
  duration: number;
  blend: boolean;
  chunks: [string, Uint8Array][];
}

export class WebpAnimWriter {
  protected readonly options: WebpAnimOptions;
  protected readonly frames: Frame[] = [];
  private readonly screen: Canvas;
  private alpha = false;

  constructor(options: WebpAnimOptions) {
    this.options = options;
    this.screen = new Uint32Array(options.width * options.height);
  }

  /** Add the next picture (see `Canvas`), shown for `duration` milliseconds. */
  add(picture: Canvas, duration: number): void {
    const { width, height, quality } = this.options;
    const screen = this.screen;
    const tolerance = quality < 100 ? this.options.tolerance : 0;
    // Pixels that must change: different, and with losses allowed, by more than the tolerance
    // or in an even area, where a small change of colour would show as a patch.
    const must = new Uint8Array(picture.length);
    let x0 = width;
    let y0 = height;
    let x1 = -1;
    let y1 = -1;
    for (let p = 0; p < picture.length; p++) {
      const t = picture[p];
      const s = screen[p];
      if (t === s) continue;
      if (tolerance && t >>> 24 === 255 && s >>> 24 === 255 && distance(t, s) <= tolerance && !flat(picture, width, p)) continue;
      must[p] = 1;
      const x = p % width;
      const y = (p - x) / width;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    const last = this.frames[this.frames.length - 1];
    if (x1 < 0 && last && last.duration + duration <= MAX_DURATION) {
      last.duration += duration;
      return;
    }
    if (x1 < 0) {
      // Nothing changed and the frame before cannot be longer: a frame of one blended transparent pixel.
      x0 = x1 = y0 = y1 = 0;
    }
    // Frames start at even offsets.
    x0 &= ~1;
    y0 &= ~1;
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    // Blend unless a pixel must become (partly) transparent; opaque throughout lets a lossy frame do without alpha.
    let blend = true;
    let opaque = true;
    for (let y = y0; y <= y1; y++) {
      for (let p = y * width + x0, end = p + w; p < end; p++) {
        if (picture[p] >>> 24 !== 255) {
          opaque = false;
          if (must[p]) blend = false;
        }
      }
    }
    // Lossless: what stays is transparent and blended. The whole rectangle where nothing can be blended.
    const argb = new Uint32Array(w * h);
    let transparent = false;
    for (let y = 0, i = 0; y < h; y++) {
      for (let p = (y0 + y) * width + x0, end = p + w; p < end; p++, i++) {
        const v = blend && !must[p] ? 0 : picture[p];
        if (v >>> 24 !== 255) transparent = true;
        argb[i] = ((v & 0xff00ff00) | ((v & 255) << 16) | ((v >>> 16) & 255)) >>> 0;
      }
    }
    // Lossy: the whole rectangle as it should look, with alpha only if the picture has transparency there.
    let lossy: [string, Uint8Array][] | null = null;
    let lossySize = Infinity;
    if (quality < 100) {
      const rgba = new Uint8Array(w * h * 4);
      for (let y = 0, i = 0; y < h; y++) {
        for (let p = (y0 + y) * width + x0, end = p + w; p < end; p++, i += 4) {
          const v = picture[p];
          rgba[i] = v & 255;
          rgba[i + 1] = (v >>> 8) & 255;
          rgba[i + 2] = (v >>> 16) & 255;
          rgba[i + 3] = v >>> 24;
        }
      }
      lossy = this.lossy(rgba, w, h, !opaque);
      lossySize = 0;
      for (const [, c] of lossy) lossySize += c.length + 8;
    }
    let chunks: [string, Uint8Array][] = [['VP8L', encodeVp8l(argb, w, h)]];
    let whole = !blend;
    // The same rectangle whole, replacing what was there: often shorter, the unchanged pixels repeating the frame
    // before. Not tried where lossy is far ahead (video): the second lossless try would not win either.
    if (blend && chunks[0][1].length < 2 * lossySize) {
      const full = new Uint32Array(w * h);
      let clear = false;
      for (let y = 0, i = 0; y < h; y++) {
        for (let p = (y0 + y) * width + x0, end = p + w; p < end; p++, i++) {
          const v = picture[p];
          if (v >>> 24 !== 255) clear = true;
          full[i] = ((v & 0xff00ff00) | ((v & 255) << 16) | ((v >>> 16) & 255)) >>> 0;
        }
      }
      // Only where it has hardly more pixels that neither the left nor the upper neighbour predicts: measured on
      // screen recordings, the whole rectangle never won above 1.1 times as many.
      if (unpredicted(full, w) < 1.1 * unpredicted(argb, w)) {
        const other = encodeVp8l(full, w, h);
        if (other.length < chunks[0][1].length) {
          chunks = [['VP8L', other]];
          whole = true;
          blend = false;
          transparent = clear;
        }
      }
    }
    if (lossy && lossySize < chunks[0][1].length + 8) {
      chunks = lossy;
      whole = true;
      // Without alpha the frame covers its rectangle, blended or not; with it, it must not blend.
      if (!opaque) blend = false;
    } else if (transparent) this.alpha = true;
    if (whole && !opaque) this.alpha = true;
    for (let y = y0; y <= y1; y++) {
      for (let p = y * width + x0, end = p + w; p < end; p++) if (whole || must[p]) screen[p] = picture[p];
    }
    this.frames.push({ x: x0, y: y0, width: w, height: h, duration, blend, chunks });
  }

  /**
   * Add the next video picture, lossy, writing only the 8×8 blocks marked in
   * `changed` (one byte per block, rows of ceil(width / 8)); the others stay
   * as the frames before left them. Pictures are opaque.
   */
  addBlocks(picture: Canvas, duration: number, changed: Uint8Array): void {
    const { width, height } = this.options;
    const across = (width + 7) >> 3;
    let bx0 = across;
    let by0 = Infinity;
    let bx1 = -1;
    let by1 = -1;
    let all = true;
    for (let i = 0; i < changed.length; i++) {
      if (!changed[i]) {
        all = false;
        continue;
      }
      const bx = i % across;
      const by = (i - bx) / across;
      if (bx < bx0) bx0 = bx;
      if (bx > bx1) bx1 = bx;
      if (by < by0) by0 = by;
      if (by > by1) by1 = by;
    }
    const last = this.frames[this.frames.length - 1];
    if (bx1 < 0 && last && last.duration + duration <= MAX_DURATION) {
      last.duration += duration;
      return;
    }
    if (bx1 < 0) bx0 = bx1 = by0 = by1 = 0;
    // Blocks start at multiples of 8, so the even offsets frames need come free.
    const x0 = bx0 * 8;
    const y0 = by0 * 8;
    const x1 = Math.min(width, (bx1 + 1) * 8);
    const y1 = Math.min(height, (by1 + 1) * 8);
    const w = x1 - x0;
    const h = y1 - y0;
    const rgba = new Uint8Array(w * h * 4);
    let clear = false;
    for (let y = 0, i = 0; y < h; y++) {
      const row = ((y0 + y) >> 3) * across;
      for (let x = 0, p = (y0 + y) * width + x0; x < w; x++, p++, i += 4) {
        const v = picture[p];
        const keep = !all && !changed[row + ((x0 + x) >> 3)];
        rgba[i] = v & 255;
        rgba[i + 1] = (v >>> 8) & 255;
        rgba[i + 2] = (v >>> 16) & 255;
        rgba[i + 3] = keep ? 0 : 255;
        if (keep) clear = true;
        else this.screen[p] = v;
      }
    }
    if (clear) this.alpha = true;
    this.frames.push({ x: x0, y: y0, width: w, height: h, duration, blend: clear, chunks: this.lossy(rgba, w, h, clear) });
  }

  protected lossy(rgba: Uint8Array, w: number, h: number, transparent: boolean): [string, Uint8Array][] {
    if (!transparent) return [['VP8 ', encodeVp8(rgba, w, h, this.options.quality)]];
    const alpha = new Uint8Array(w * h);
    for (let i = 0; i < alpha.length; i++) alpha[i] = rgba[i * 4 + 3];
    return [
      ['ALPH', encodeAlpha(alpha, w, h)],
      ['VP8 ', encodeVp8(fillTransparent(rgba, w, h), w, h, this.options.quality)],
    ];
  }

  /** The whole file. */
  finish(): Uint8Array {
    const { width, height, loops } = this.options;
    const header = new Uint8Array([0x02 | (this.alpha ? 0x10 : 0), 0, 0, 0, ...bytes3(width - 1), ...bytes3(height - 1)]);
    const chunks: [string, Uint8Array][] = [
      ['VP8X', header],
      ['ANIM', new Uint8Array([0, 0, 0, 0, loops & 255, (loops >> 8) & 255])],
    ];
    for (const f of this.frames) {
      const inner = riff(f.chunks).subarray(12);
      const head = [...bytes3(f.x >> 1), ...bytes3(f.y >> 1), ...bytes3(f.width - 1), ...bytes3(f.height - 1), ...bytes3(f.duration), f.blend ? 0 : 2];
      const payload = new Uint8Array(16 + inner.length);
      payload.set(head);
      payload.set(inner, 16);
      chunks.push(['ANMF', payload]);
    }
    return riff(chunks);
  }

  get count(): number {
    return this.frames.length;
  }
}
