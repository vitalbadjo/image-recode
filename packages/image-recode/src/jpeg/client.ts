// Page side of the JPEG encoder: hand the pixels to the worker, check the result.

import { ImageRecodeError } from '../errors.ts';
import { offThread } from '../offthread.ts';
import type { EncodeRequest } from './protocol.ts';
import type { Surface } from '../native.ts';
import { detectFormat } from '../signature.ts';

/**
 * Encode RGBA pixels as JPEG in a worker. Resolves with no bytes when the
 * worker cannot start (a strict CSP, a bundler that does not know the
 * `new URL(..., import.meta.url)` pattern): the browser's own encoder is there
 * for that, and a large photo would hold the page for too long.
 */
export function encodeOffThread(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  quality: number,
  full: boolean,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  const request: EncodeRequest = { buffer: pixels.buffer as ArrayBuffer, width, height, quality, full };
  return offThread(
    () => new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }),
    request,
    async () => new Uint8Array(0),
    signal,
    'JPEG encoder',
  );
}

/**
 * Encode what is on the canvas as JPEG, off the main thread. Undefined when
 * this encoder cannot run here; the caller then asks the browser. Throws on
 * abort (signal) as 'aborted'.
 */
export async function encodeSurface(
  surface: Surface,
  quality: number,
  chroma: unknown,
  signal: AbortSignal | undefined,
): Promise<Blob | undefined> {
  // Checked here and not with the other options: the core has no room for it.
  if (chroma !== undefined && chroma !== '4:2:0' && chroma !== '4:4:4') {
    throw new ImageRecodeError('invalid-options', "`chroma` must be '4:2:0' or '4:4:4'.");
  }
  const { width, height } = surface;
  let pixels: Uint8ClampedArray;
  try {
    pixels = surface.context.getImageData(0, 0, width, height).data;
  } catch {
    return undefined;
  }
  if (signal?.aborted) {
    throw new ImageRecodeError('aborted', 'The conversion was aborted.', { cause: signal.reason });
  }
  const bytes = await encodeOffThread(pixels, width, height, quality, chroma === '4:4:4', signal);
  if (!bytes.length) return undefined;
  if (detectFormat(bytes) !== 'jpeg') {
    throw new ImageRecodeError('encode-failed', 'The JPEG encoder produced an invalid file.');
  }
  return new Blob([bytes as Uint8Array<ArrayBuffer>]);
}
