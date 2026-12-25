// Page side of the encoder: hand the pixels to the worker, check the result.

import { ImageRecodeError } from '../errors.ts';
import { offThread } from '../offthread.ts';
import type { EncodeRequest } from './protocol.ts';
import type { Surface } from '../native.ts';
import { detectFormat } from '../signature.ts';

/** Largest side the WebP format can store. */
const WEBP_MAX_SIDE = 16383;

async function encodeHere(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  quality: number,
): Promise<Uint8Array> {
  const { encodeWebp } = await import('./encode.ts');
  return encodeWebp({ data: pixels, width, height }, { quality });
}

export function encodeOffThread(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  quality: number,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  const request: EncodeRequest = { buffer: pixels.buffer as ArrayBuffer, width, height, quality };
  return offThread(
    () => new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }),
    request,
    () => encodeHere(pixels, width, height, quality),
    signal,
    'WebP encoder',
  );
}

/** Encode what is on the canvas as WebP, off the main thread. Throws on abort (signal) as 'aborted'. */
export async function encodeSurface(surface: Surface, quality: number, signal: AbortSignal | undefined): Promise<Uint8Array> {
  const { width, height } = surface;
  if (width > WEBP_MAX_SIDE || height > WEBP_MAX_SIDE) {
    throw new ImageRecodeError(
      'too-large',
      `WebP stores at most ${WEBP_MAX_SIDE} pixels per side; this image is ${width}x${height}. Set resize.`,
    );
  }
  let pixels: Uint8ClampedArray;
  try {
    pixels = surface.context.getImageData(0, 0, width, height).data;
  } catch (cause) {
    throw new ImageRecodeError('too-large', 'The browser could not read the pixels of this image.', {
      cause,
    });
  }
  if (signal?.aborted) {
    throw new ImageRecodeError('aborted', 'The conversion was aborted.', { cause: signal.reason });
  }
  const bytes = await encodeOffThread(pixels, width, height, quality, signal);
  if (detectFormat(bytes) !== 'webp') {
    throw new ImageRecodeError('encode-failed', 'The WebP encoder produced an invalid file.');
  }
  return bytes;
}
