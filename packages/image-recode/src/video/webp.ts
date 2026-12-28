// The animated WebP writer of gif/anim.ts, keeping what VP8 rebuilt of the
// last frame it wrote: the video encoder compares the next picture with what
// is shown, not only with what was written (see encode.ts). The writer comes
// as an argument: gif/anim.ts stays a module that is only ever loaded on
// demand, so convertGif fetches nothing more for it.

import type { WebpAnimWriter } from '../gif/anim.ts';
import { encodeAlpha } from '../webp/alpha.ts';
import { fillTransparent } from '../webp/encode.ts';
import { encodeVp8 } from '../webp/vp8.ts';

/** The last frame as VP8 rebuilt it (Y'CbCr, before its loop filter), each plane with a border of one pixel on the top and left. */
export interface Rebuilt {
  y: Uint8Array;
  u: Uint8Array;
  v: Uint8Array;
  yStride: number;
  uvStride: number;
}

export interface VideoWebpWriter extends WebpAnimWriter {
  /** Set by each frame VP8 codes. */
  rebuilt: Rebuilt | null;
  /** Where the last frame went. */
  readonly last: { x: number; y: number; width: number; height: number };
}

export function rebuilding(Writer: typeof WebpAnimWriter): new (...options: ConstructorParameters<typeof WebpAnimWriter>) => VideoWebpWriter {
  return class Rebuilding extends Writer implements VideoWebpWriter {
    rebuilt: Rebuilt | null = null;

    /** Where the last frame went. */
    get last(): { x: number; y: number; width: number; height: number } {
      return this.frames[this.frames.length - 1];
    }

    protected override lossy(rgba: Uint8Array, w: number, h: number, transparent: boolean): [string, Uint8Array][] {
      const vp8 = encodeVp8(transparent ? fillTransparent(rgba, w, h) : rgba, w, h, this.options.quality, {
        inspect: (r) => (this.rebuilt = r),
      });
      if (!transparent) return [['VP8 ', vp8]];
      const alpha = new Uint8Array(w * h);
      for (let i = 0; i < alpha.length; i++) alpha[i] = rgba[i * 4 + 3];
      return [
        ['ALPH', encodeAlpha(alpha, w, h)],
        ['VP8 ', vp8],
      ];
    }
  };
}
