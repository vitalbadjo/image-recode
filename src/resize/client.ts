// Our own shrinking, for browsers whose canvas skips pixels: read the pixels,
// filter them in a worker, draw the result.

import { ImageRecodeError } from '../errors.ts';
import type { Placement, Surface } from '../native.ts';
import { offThread } from '../offthread.ts';
import type { NewCanvas } from './probe.ts';
import type { ResizeRequest } from './protocol.ts';

/**
 * Draw the part of the image that `spot` takes onto `target`, shrunk to
 * `spot.dw` by `spot.dh` by our own filter.
 * @returns false, with nothing drawn, when the pixels cannot be read (too large)
 */
export async function shrinkHere(
  bitmap: ImageBitmap,
  spot: Placement,
  target: Surface['context'],
  signal: AbortSignal | undefined,
  newCanvas: NewCanvas,
): Promise<boolean> {
  const sw = Math.round(spot.sw);
  const sh = Math.round(spot.sh);
  const { dw, dh } = spot;
  let pixels: Uint8ClampedArray;
  try {
    const full = newCanvas(sw, sh);
    const context = full.getContext('2d') as Surface['context'];
    context.drawImage(bitmap, spot.sx, spot.sy, spot.sw, spot.sh, 0, 0, sw, sh);
    pixels = context.getImageData(0, 0, sw, sh).data;
    // Give the full-size canvas back before the work starts.
    full.width = full.height = 0;
  } catch {
    return false;
  }
  if (signal?.aborted) {
    throw new ImageRecodeError('aborted', 'The conversion was aborted.', { cause: signal.reason });
  }
  const request: ResizeRequest = { buffer: pixels.buffer as ArrayBuffer, sw, sh, dw, dh };
  const bytes = await offThread(
    () => new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }),
    request,
    async () => new Uint8Array((await import('./lanczos.ts')).resample(pixels, sw, sh, dw, dh).buffer),
    signal,
    'resize',
  );
  const small = newCanvas(dw, dh);
  const image = new ImageData(new Uint8ClampedArray(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.length), dw, dh);
  (small.getContext('2d') as Surface['context']).putImageData(image, 0, 0);
  // Drawn, not put: what is already on the target (a background) shows through transparent parts.
  target.drawImage(small, spot.dx, spot.dy);
  return true;
}
