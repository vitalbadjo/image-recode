// Video pictures, all of one size and in order, into an animated GIF or
// WebP, without keeping them: at most seven are held at a time.
//
// Noise: each picture is averaged, pixel by pixel, with those of the next six
// that are close to it, so that grain and compression noise do not make
// still parts change from frame to frame; moving parts differ by more and
// are left as they are.
//
// GIF: a pixel that changed little since it was last written keeps what is
// shown (it is transparent in the frame); the others get the colours of the
// frame's palette (see palette.ts), with dots on smooth shading.
// WebP: only the 8×8 blocks that changed are written, lossy, over the
// frames before.

import { distance, GifWriter } from '../gif/write.ts';
import { choosePalette, mapPixels, Nearest, type Palette } from './palette.ts';
import type { Rebuilt } from './webp.ts';

type Canvas = Uint32Array;

export interface VideoJob {
  to: 'gif' | 'webp';
  width: number;
  height: number;
  /** Pictures per second. */
  fps: number;
  /** 0..100. */
  quality: number;
  dither: boolean | 'auto';
}

/** How many of the next pictures the noise is averaged over. */
const AHEAD = 6;
/** Largest difference (0..255, per channel) of a later pixel that is still the same thing, noise apart. */
const NOISE = 10;

/** GIF: how far (see `distance`; 40 levels of blue alone, 23 of grey) what is shown may be from the picture before the pixel is written once more. */
const FAR = 3200;
/** GIF: at most so many times in a row: the palette of the next frame may have the colour, or may not. */
const REDO = 1;
/**
 * WebP: VP8 errs most where a block shares its 16×16 macroblock with a sharp
 * edge, as when a thin line passes next to it, in colour more than in
 * brightness: written again once the line has gone, the block comes out right.
 * A block is smooth when its brightness spans fewer levels than this.
 */
const SMOOTH = 24;

/** Colour error a pixel may drift by before it is written again (see `distance`): about 3 levels at 100, 14 at 50. */
const drift = (quality: number): number => Math.round(80 + 1600 * ((100 - quality) / 50) ** 2);

export class VideoAnimator {
  private readonly job: VideoJob;
  private readonly queue: Canvas[] = [];
  private count = 0;
  private readonly gif: GifWriter | null = null;
  private webp: import('./webp.ts').VideoWebpWriter | null = null;
  /** The denoised picture each pixel was last written from. */
  private readonly base: Canvas;
  private palette: Palette | null = null;
  private nearest: Nearest | null = null;
  private readonly limit: number;
  /** GIF: how far what is shown may be from the picture (see FAR). */
  private far = FAR;
  /** GIF: how many times in a row each pixel was written only because what was shown was off. */
  private redone: Uint8Array | null = null;
  /** WebP: what is shown, as VP8 rebuilt it. */
  private shownC: Canvas | null = null;
  /** WebP: the blocks last written only because what was shown was off. */
  private again: Uint8Array | null = null;
  /** WebP: the blocks that changed in the picture before, and those written for it. */
  private moved: Uint8Array | null = null;
  private written: Uint8Array | null = null;

  constructor(job: VideoJob, webp: ReturnType<typeof import('./webp.ts').rebuilding> | null) {
    this.job = job;
    this.base = new Uint32Array(job.width * job.height);
    // WebP: a block written again carries VP8's own error, of the size of a looser threshold; keeping it costs nothing more.
    // Measured on camera video: 22% smaller at the same SSIM than with the threshold of GIF.
    this.limit = job.quality >= 100 ? drift(100) : drift(job.to === 'webp' ? Math.max(0, job.quality - 40) : job.quality);
    if (job.to === 'gif') {
      // The lossy LZW of gif/write.ts on top, at its own scale.
      const tolerance = job.quality >= 100 ? 0 : Math.round(1000 * ((100 - job.quality) / 20) ** 2);
      // Below quality 65 the LZW's tolerance passes FAR: it would keep on screen the colours written again,
      // and the bytes would be spent for nothing (measured: 16% to 18% more at 50, the dots still there).
      if (tolerance > FAR) this.far = Infinity;
      this.gif = new GifWriter({ width: job.width, height: job.height, palette: null, loops: 0, tolerance, once: true });
    } else if (webp) {
      // The same number gives about the same picture in both formats (SSIM of brightness on camera video):
      // GIF at 60, 80 and 90 matches VP8 at 4, 20 and 30. Below 55 GIF is coarser than VP8 can be.
      const q = job.quality;
      const quality = q >= 100 ? 100 : q <= 55 ? 0 : q <= 80 ? (q - 55) * 0.8 : 20 + (q - 80);
      this.webp = new webp({ width: job.width, height: job.height, loops: 0, quality, tolerance: 0 });
    }
  }

  /** Add the next picture (job.width × job.height, 0xAABBGGRR). */
  push(picture: Canvas): void {
    this.queue.push(picture);
    if (this.queue.length > AHEAD) this.write();
  }

  /** Write what is left; the file. */
  finish(): Uint8Array {
    while (this.queue.length) this.write();
    return this.gif ? this.gif.finish() : this.webp!.finish();
  }

  get frames(): number {
    return this.count;
  }

  /** Time of picture k, in units per second, so that the sum stays on the clock. */
  private span(k: number, units: number): number {
    const { fps } = this.job;
    return Math.round((units * (k + 1)) / fps) - Math.round((units * k) / fps);
  }

  private write(): void {
    const picture = denoise(this.queue);
    this.queue.shift();
    const k = this.count++;
    if (this.gif) this.writeGif(picture, k);
    else this.writeWebp(picture, k);
  }

  private writeGif(picture: Canvas, k: number): void {
    const gif = this.gif!;
    const { width, dither } = this.job;
    const size = picture.length;
    const shown = gif.shown;
    const keep = new Uint8Array(size);
    const changing: number[] = [];
    const redone = (this.redone ??= new Uint8Array(size));
    if (shown) {
      const { base, limit } = this;
      for (let p = 0; p < size; p++) {
        const c = picture[p];
        if (c >>> 24 >= 128 && shown[p] !== 0 && distance(c, base[p]) <= limit) {
          // Close to what was written, but what the palette made of it is far off (a line's soft edge, say):
          // written once more, or it stays on screen with the picture back to what it was. Once: where the
          // palette cannot do better, again and again would only cost.
          if (redone[p] >= REDO || distance(c, shown[p]) <= this.far) {
            keep[p] = 1;
            continue;
          }
          redone[p]++;
        } else redone[p] = 0;
        changing.push(c);
      }
    }
    const palette = choosePalette(shown ? Uint32Array.from(changing) : picture, this.palette);
    if (palette !== this.palette) {
      this.palette = palette;
      this.nearest = new Nearest(palette.colours);
    }
    const out = new Uint32Array(size);
    mapPixels(picture, width, this.nearest!, keep, shown ?? out, dither, out);
    for (let p = 0; p < size; p++) if (!keep[p]) this.base[p] = picture[p];
    gif.add({ canvas: out, delay: this.span(k, 100), source: null });
  }

  private writeWebp(picture: Canvas, k: number): void {
    const webp = this.webp!;
    const { width, height, quality } = this.job;
    const across = (width + 7) >> 3;
    const down = (height + 7) >> 3;
    const changed = new Uint8Array(across * down);
    const { base } = this;
    const limit = this.limit;
    const first = k === 0;
    const shownC = (this.shownC ??= new Uint32Array(width * height));
    const again = (this.again ??= new Uint8Array(across * down));
    const moved = this.moved;
    const written = this.written;
    const near = (bx: number, by: number): boolean => {
      for (let y = Math.max(0, by - 1); y <= Math.min(down - 1, by + 1); y++) for (let x = Math.max(0, bx - 1); x <= Math.min(across - 1, bx + 1); x++) if (moved![y * across + x]) return true;
      return false;
    };
    const normal = new Uint8Array(across * down);
    for (let by = 0; by < down; by++) {
      for (let bx = 0; bx < across; bx++) {
        let total = 0;
        let worst = 0;
        let off = 0;
        let low = 255;
        let high = 0;
        let n = 0;
        for (let y = by * 8; y < Math.min(height, by * 8 + 8); y++) {
          for (let x = bx * 8, p = y * width + x; x < Math.min(width, bx * 8 + 8); x++, p++) {
            const c = picture[p];
            const d = distance(c, base[p]);
            total += d;
            if (d > worst) worst = d;
            const l = luma(c);
            const o = distance(c, shownC[p]);
            if (o > off) off = o;
            if (l < low) low = l;
            if (l > high) high = l;
            n++;
          }
        }
        // A block changes when any pixel moved by more than the drift, or the block as a whole by a quarter of it.
        const b = by * across + bx;
        if (first || quality >= 100 || worst > limit || total > (n * limit) / 4) {
          changed[b] = 1;
          normal[b] = first ? 0 : 1;
          again[b] = 0;
        } else if (high - low < SMOOTH && ((off > FAR && !again[b]) || (written?.[b] && near(bx, by)))) {
          // A smooth block that VP8 made off by more than a little (FAR, as for GIF): once more, not again and
          // again where VP8 cannot do better. Or a smooth block written next to something that moved: VP8's
          // loop filter carries the colour of a sharp edge a few pixels across the border of its macroblock,
          // and that is not in what VP8 rebuilt; again while the thing next to it moves, and once after.
          // Not on texture: VP8 errs there anyway, and a dot does not show.
          changed[b] = again[b] = 1;
        }
      }
    }
    for (let by = 0; by < down; by++) {
      for (let bx = 0; bx < across; bx++) {
        if (!changed[by * across + bx]) continue;
        for (let y = by * 8; y < Math.min(height, by * 8 + 8); y++) {
          const row = y * width;
          base.set(picture.subarray(row + bx * 8, row + Math.min(width, bx * 8 + 8)), row + bx * 8);
        }
      }
    }
    this.moved = normal;
    this.written = changed;
    const ms = this.span(k, 1000);
    webp.rebuilt = null;
    if (quality >= 100) webp.add(picture, ms);
    else webp.addBlocks(picture, ms, changed);
    const rebuilt = webp.rebuilt as Rebuilt | null;
    if (rebuilt && quality < 100) {
      // What is shown now in the blocks just written: VP8's Y'CbCr (BT.601, studio range) back to RGB.
      const { x: x0, y: y0, width: w, height: h } = webp.last;
      const { y: Y, u: U, v: V, yStride, uvStride } = rebuilt;
      for (let y = 0; y < h; y++) {
        for (let x = 0, p = (y0 + y) * width + x0; x < w; x++, p++) {
          if (!changed[((y0 + y) >> 3) * across + ((x0 + x) >> 3)]) continue;
          const l = 1.164 * (Y[(y + 1) * yStride + x + 1] - 16);
          const at = ((y >> 1) + 1) * uvStride + (x >> 1) + 1;
          const cb = U[at] - 128;
          const cr = V[at] - 128;
          shownC[p] = rgbOf(l + 1.596 * cr, l - 0.392 * cb - 0.813 * cr, l + 2.017 * cb);
        }
      }
    }
  }
}

const byte = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));
const rgbOf = (r: number, g: number, b: number): number => (0xff000000 | (byte(b) << 16) | (byte(g) << 8) | byte(r)) >>> 0;

/** Brightness as VP8 stores it (16..235). */
const luma = (c: number): number => ((16829 * (c & 255) + 33039 * ((c >>> 8) & 255) + 6416 * ((c >>> 16) & 255) + 32768) >> 16) + 16;

/** The first picture of `queue`, each pixel averaged with the same pixel of the later ones that are close to it. */
export function denoise(queue: Canvas[]): Canvas {
  const now = queue[0];
  if (queue.length === 1) return now;
  const out = new Uint32Array(now.length);
  const later = queue.slice(1, AHEAD + 1);
  for (let p = 0; p < now.length; p++) {
    const c = now[p];
    if (c >>> 24 < 128) {
      out[p] = c;
      continue;
    }
    const r0 = c & 255;
    const g0 = (c >>> 8) & 255;
    const b0 = (c >>> 16) & 255;
    let r = r0;
    let g = g0;
    let b = b0;
    let n = 1;
    for (let i = 0; i < later.length; i++) {
      const v = later[i][p];
      const vr = v & 255;
      const vg = (v >>> 8) & 255;
      const vb = (v >>> 16) & 255;
      // Stop at the first that differs: what follows it is another picture there.
      if (v >>> 24 < 128 || Math.abs(vr - r0) > NOISE || Math.abs(vg - g0) > NOISE || Math.abs(vb - b0) > NOISE) break;
      r += vr;
      g += vg;
      b += vb;
      n++;
    }
    out[p] = n === 1 ? c : (((r / n + 0.5) | 0) | (((g / n + 0.5) | 0) << 8) | (((b / n + 0.5) | 0) << 16) | 0xff000000) >>> 0;
  }
  return out;
}
