// Does this browser's canvas skip pixels when it scales down by more than
// half (thin lines and textures then shimmer)? Found out by trying, once per
// page. Only then is our own filter loaded.

import type { Placement, Surface } from '../native.ts';

/** The canvas the library draws on in this browser; passed in, so that the check and the work use the very same kind. */
export type NewCanvas = (width: number, height: number) => Surface['canvas'];

/** Side of the test pattern and of its reduction: a factor that no simple filter gets right by luck. */
const FROM = 80;
const TO = 24;

/**
 * Shrink one-pixel black and white stripes the way `drawToCanvas` does. A
 * careful filter gives an even grey; a canvas that skips pixels gives stripes.
 */
export async function skipsPixels(newCanvas: NewCanvas): Promise<boolean> {
  const stripes = newCanvas(FROM, FROM);
  const pen = stripes.getContext('2d') as Surface['context'];
  pen.fillStyle = '#fff';
  pen.fillRect(0, 0, FROM, FROM);
  pen.fillStyle = '#000';
  for (let x = 0; x < FROM; x += 2) pen.fillRect(x, 0, 1, FROM);
  const file =
    'convertToBlob' in stripes ? await stripes.convertToBlob() : await new Promise<Blob | null>((resolve) => stripes.toBlob(resolve));
  if (!file) return false;
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  let context: Surface['context'];
  try {
    context = newCanvas(TO, TO).getContext('2d') as Surface['context'];
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, TO, TO);
  } finally {
    // Closed before the pixels are read, as `drawToCanvas` does: in Safari the result depends on it.
    bitmap.close();
  }
  // The middle row, without the edge pixels.
  const row = context.getImageData(2, TO >> 1, TO - 4, 1).data;
  let low = 255;
  let high = 0;
  for (let i = 0; i < row.length; i += 4) {
    low = Math.min(low, row[i]);
    high = Math.max(high, row[i]);
  }
  return high - low > 40;
}

let verdict: Promise<boolean> | undefined;
/** True when this browser's canvas skips pixels on a strong reduction. Asked once. */
export const browserSkipsPixels = (newCanvas: NewCanvas): Promise<boolean> => (verdict ??= skipsPixels(newCanvas).catch(() => false));

/**
 * Draw the part of the image that `spot` takes onto `target`, shrunk by our
 * own filter, if this browser needs it.
 * @returns false, with nothing drawn, when the browser scales well itself or
 *   the pixels cannot be read (too large): the caller then lets the browser scale
 */
export async function shrink(
  bitmap: ImageBitmap,
  spot: Placement,
  target: Surface['context'],
  signal: AbortSignal | undefined,
  newCanvas: NewCanvas,
): Promise<boolean> {
  return (await browserSkipsPixels(newCanvas)) && (await import('./client.ts')).shrinkHere(bitmap, spot, target, signal, newCanvas);
}
