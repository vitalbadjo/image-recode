// Page side of the AVIF encoder. Not part of the public API yet: only the
// manual page uses it, while the encoder is at its first stage.

import { offThread } from '../offthread.ts';
import type { EncodeRequest } from './protocol.ts';

/** Encode RGBA pixels as AVIF in a worker; on the main thread if the worker cannot start. */
export function encodeOffThread(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  quality: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const request: EncodeRequest = { buffer: pixels.buffer as ArrayBuffer, width, height, quality };
  const copy = pixels.slice();
  return offThread(
    () => new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }),
    request,
    // The module comes to the page only if the worker cannot start.
    async () => (await import('./encode.ts')).encodeAvif({ data: copy, width, height }, { quality }),
    signal,
    'AVIF encoder',
  );
}
