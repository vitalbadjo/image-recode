// Everything the browser already does well: decoding, EXIF rotation,
// resizing and its own encoders.

import { ImageRecodeError } from './errors.ts';
import type { ConvertWarning, ResizeOptions } from './types.ts';

export interface Surface {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
  width: number;
  height: number;
  /** `fit: 'cover'` could not reach the size without enlarging. */
  limited: boolean;
}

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
export function place(w: number, h: number, resize: ResizeOptions | undefined): Placement {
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

const newCanvas = (width: number, height: number): Surface['canvas'] =>
  typeof OffscreenCanvas === 'function'
    ? new OffscreenCanvas(width, height)
    : Object.assign(document.createElement('canvas'), { width, height });

/**
 * Decode the input (rotated as its EXIF says) and draw it at the target size.
 * @param background CSS colour; none keeps transparency
 * @param under paint the background under the image too (JPEG), not only around it
 * @param notes warnings of the conversion; opening the input may add to them
 */
export async function drawToCanvas(
  source: Blob,
  resize: ResizeOptions | undefined,
  background: string | undefined,
  under: boolean,
  signal: AbortSignal | undefined,
  notes: ConvertWarning[],
): Promise<Surface> {
  let bitmap: ImageBitmap;
  try {
    // An SVG never goes to the browser as a bitmap: where one is taken, it comes at its own size, too small to enlarge.
    bitmap = await (/svg/.test(source.type) ? Promise.reject() : createImageBitmap(source, { imageOrientation: 'from-image' }));
  } catch (cause) {
    // An SVG, drawn at the size of the result; HEIC where the browser decodes HEVC video only; or an error that names the format.
    bitmap = await (await import('./heif/open.ts')).openOtherwise(source, cause, resize, notes);
  }
  try {
    const spot = place(bitmap.width, bitmap.height, resize);
    const { width, height } = spot;
    const canvas = newCanvas(width, height);
    const context = canvas.getContext('2d') as Surface['context'] | null;
    if (!context) {
      throw new ImageRecodeError('too-large', `The browser could not create a ${width}x${height} canvas.`);
    }
    context.imageSmoothingQuality = 'high';
    if (background !== undefined) {
      // An unknown colour leaves fillStyle unchanged, which is how we detect it.
      context.fillStyle = '#010203';
      context.fillStyle = background;
      const probe = context.fillStyle;
      context.fillStyle = '#040506';
      context.fillStyle = background;
      if (probe !== context.fillStyle) {
        throw new ImageRecodeError('invalid-options', '`background` must be a CSS colour.');
      }
      context.fillRect(0, 0, width, height);
      // Around the image only: its own transparency stays.
      if (!under) context.clearRect(spot.dx, spot.dy, spot.dw, spot.dh);
    }
    // Less than half the size: browsers that skip pixels there get our own filter.
    if (!(spot.dw * 2 < spot.sw && (await (await import('./resize/probe.ts')).shrink(bitmap, spot, context, signal, newCanvas)))) {
      context.drawImage(bitmap, spot.sx, spot.sy, spot.sw, spot.sh, spot.dx, spot.dy, spot.dw, spot.dh);
    }
    return { canvas, context, width, height, limited: spot.limited };
  } finally {
    // Closed before the canvas is read or encoded, and not only to free memory:
    // Safari then scales the pending drawing with a careful filter, and skips
    // pixels if the bitmap is still open when the canvas is read (measured in
    // Safari 27.2). The check in resize/probe.ts keeps the same order.
    bitmap.close();
  }
}

/** Ask the browser to encode the canvas. Null when it produced nothing. */
export async function encodeNative(
  surface: Surface,
  type: string,
  quality: number | undefined,
): Promise<Blob | null> {
  const { canvas } = surface;
  try {
    if ('convertToBlob' in canvas) return await canvas.convertToBlob({ type, quality });
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
  } catch {
    return null;
  }
}
