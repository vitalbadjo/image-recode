// Page side of the encoder: start the worker, hand it the pixels, clean up.
// If the worker cannot start (a strict CSP, a bundler that does not know the
// `new URL(..., import.meta.url)` pattern), encode on the main thread instead.

import { ImageRecodeError } from '../errors.ts';
import type { EncodeRequest, WorkerMessage } from './protocol.ts';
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
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    } catch {
      resolve(encodeHere(pixels, width, height, quality));
      return;
    }

    let ready = false;
    let stopped = false;
    const stop = (): void => {
      stopped = true;
      worker.terminate();
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      stop();
      reject(new ImageRecodeError('aborted', 'The conversion was aborted.', { cause: signal?.reason }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
      const message = event.data;
      if (stopped) return; // a message that was already on its way
      if (message.type === 'ready') {
        // Only now give the pixels away: until the worker has loaded we may
        // still need them for the main-thread fallback.
        ready = true;
        const request: EncodeRequest = { buffer: pixels.buffer as ArrayBuffer, width, height, quality };
        worker.postMessage(request, [request.buffer]);
        return;
      }
      stop();
      if (message.type === 'done') resolve(new Uint8Array(message.buffer));
      else reject(new ImageRecodeError('encode-failed', `WebP encoder failed: ${message.message}`));
    };
    worker.onerror = (event) => {
      event.preventDefault?.();
      if (stopped) return;
      stop();
      if (ready) {
        reject(new ImageRecodeError('encode-failed', 'The WebP encoder worker crashed.'));
      } else {
        encodeHere(pixels, width, height, quality).then(resolve, (cause: unknown) =>
          reject(new ImageRecodeError('encode-failed', 'The WebP encoder failed.', { cause })),
        );
      }
    };
  });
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
