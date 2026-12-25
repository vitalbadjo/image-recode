// Everything the browser already does well: decoding, EXIF rotation,
// resizing and its own encoders.

import { ImageRecodeError } from './errors.ts';

export interface Surface {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
  width: number;
  height: number;
}

/** Size after limiting the width; never upscales, never returns zero. */
export function fitWidth(
  width: number,
  height: number,
  maxWidth: number | undefined,
): { width: number; height: number } {
  if (!maxWidth || width <= maxWidth) return { width, height };
  return { width: maxWidth, height: Math.max(1, Math.round((height * maxWidth) / width)) };
}

/**
 * Decode the input (rotated as its EXIF says) and draw it at the target size.
 * @param background CSS colour painted under the image; none keeps transparency
 */
export async function drawToCanvas(
  source: Blob,
  maxWidth: number | undefined,
  background?: string,
): Promise<Surface> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(source, { imageOrientation: 'from-image' });
  } catch (cause) {
    throw new ImageRecodeError('decode-failed', 'The browser could not read this file as an image.', {
      cause,
    });
  }
  try {
    const { width, height } = fitWidth(bitmap.width, bitmap.height, maxWidth);
    const canvas =
      typeof OffscreenCanvas === 'function'
        ? new OffscreenCanvas(width, height)
        : Object.assign(document.createElement('canvas'), { width, height });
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
        throw new ImageRecodeError('invalid-options', `\`background\` is not a CSS colour: ${background}`);
      }
      context.fillRect(0, 0, width, height);
    }
    context.drawImage(bitmap, 0, 0, width, height);
    return { canvas, context, width, height };
  } finally {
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
