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

/** Colour error a pixel may drift by before it is written again (see `distance`): about 3 levels at 100, 14 at 50. */
const drift = (quality: number): number => Math.round(80 + 1600 * ((100 - quality) / 50) ** 2);

export class VideoAnimator {
  private readonly job: VideoJob;
  private readonly queue: Canvas[] = [];
  private count = 0;
  private readonly gif: GifWriter | null = null;
  private webp: import('../gif/anim.ts').WebpAnimWriter | null = null;
  /** The denoised picture each pixel was last written from. */
  private readonly base: Canvas;
  private palette: Palette | null = null;
  private nearest: Nearest | null = null;
  private readonly limit: number;

  constructor(job: VideoJob, webp: typeof import('../gif/anim.ts').WebpAnimWriter | null) {
    this.job = job;
    this.base = new Uint32Array(job.width * job.height);
    // WebP: a block written again carries VP8's own error, of the size of a looser threshold; keeping it costs nothing more.
    // Measured on camera video: 22% smaller at the same SSIM than with the threshold of GIF.
    this.limit = job.quality >= 100 ? drift(100) : drift(job.to === 'webp' ? Math.max(0, job.quality - 40) : job.quality);
    if (job.to === 'gif') {
      // The lossy LZW of gif/write.ts on top, at its own scale.
      const tolerance = job.quality >= 100 ? 0 : Math.round(1000 * ((100 - job.quality) / 20) ** 2);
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
    if (shown) {
      const { base, limit } = this;
      for (let p = 0; p < size; p++) {
        const c = picture[p];
        if (c >>> 24 >= 128 && shown[p] !== 0 && distance(c, base[p]) <= limit) keep[p] = 1;
        else changing.push(c);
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
    for (let by = 0; by < down; by++) {
      for (let bx = 0; bx < across; bx++) {
        let total = 0;
        let worst = 0;
        let n = 0;
        for (let y = by * 8; y < Math.min(height, by * 8 + 8); y++) {
          for (let x = bx * 8, p = y * width + x; x < Math.min(width, bx * 8 + 8); x++, p++) {
            const d = distance(picture[p], base[p]);
            total += d;
            if (d > worst) worst = d;
            n++;
          }
        }
        // A block changes when any pixel moved by more than the drift, or the block as a whole by a quarter of it.
        if (first || quality >= 100 || worst > limit || total > (n * limit) / 4) changed[by * across + bx] = 1;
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
    const ms = this.span(k, 1000);
    if (quality >= 100) webp.add(picture, ms);
    else webp.addBlocks(picture, ms, changed);
  }
}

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
