// Where a resized frame goes: the same arithmetic as `place` in native.ts.
// It is repeated here and not imported so that the GIF entry shares no
// module with the core of convertImage: a shared module becomes a chunk of
// its own, and the core would grow by the cost of loading it. A test checks
// that both give the same answer.

import type { ResizeOptions } from '../types.ts';

/** Where the image goes: the canvas size, the part of the source that is used and where it is drawn. */
export interface Placement {
  width: number;
  height: number;
  /** Source rectangle. */
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  /** Destination rectangle on the canvas. */
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  limited: boolean;
}

const side = (value: number): number => Math.max(1, Math.round(value));

/** Work out the result size for an image of `w` by `h` pixels. No side ever comes out as zero. */
export function placeFrame(w: number, h: number, resize: ResizeOptions | undefined): Placement {
  const { width, height, fit, upscale } = resize ?? {};
  // 'cover' and 'contain' always come with both sides: the options are checked first.
  const cover = fit === 'cover';
  const x = width ? width / w : Infinity;
  const y = height ? height / h : Infinity;
  let scale = cover ? Math.max(x, y) : Math.min(x, y);
  if (scale === Infinity) scale = 1; // no size given
  // Above 1 the image would have to grow. 'cover' then keeps the proportions
  // asked for, at the image's own scale.
  const grow = scale > 1 && !upscale ? scale : 1;
  scale /= grow;
  const limited = cover && grow > 1;
  // The whole image at that scale, and the canvas it goes on.
  const iw = side(w * scale);
  const ih = side(h * scale);
  const cw = fit === 'contain' ? width! : cover ? side(width! / grow) : iw;
  const ch = fit === 'contain' ? height! : cover ? side(height! / grow) : ih;
  // 'cover' takes the middle of the source, the others put the image in the middle of the canvas.
  const sw = cover ? Math.min(w, cw / scale) : w;
  const sh = cover ? Math.min(h, ch / scale) : h;
  const dw = cover ? cw : Math.min(cw, iw);
  const dh = cover ? ch : Math.min(ch, ih);
  return { width: cw, height: ch, sx: (w - sw) / 2, sy: (h - sh) / 2, sw, sh, dx: (cw - dw) >> 1, dy: (ch - dh) >> 1, dw, dh, limited };
}
