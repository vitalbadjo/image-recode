// Run a job in a worker: start it, hand it a buffer when it is ready, clean up.
// If the worker cannot start (a strict CSP, a bundler that does not know the
// `new URL(..., import.meta.url)` pattern), the job runs on the main thread.

import { ImageRecodeError, type ImageRecodeErrorCode } from './errors.ts';

export type WorkerMessage =
  /** Sent once when the worker script has loaded. */
  | { type: 'ready' }
  | { type: 'done'; buffer: ArrayBuffer }
  /** `code` when the job failed with an ImageRecodeError of its own (a damaged file, a limit). */
  | { type: 'error'; message: string; code?: ImageRecodeErrorCode };

/**
 * @param start creates the worker; it may throw
 * @param request what the worker gets; its `buffer` is transferred, not copied
 * @param here the same job on the main thread, for when the worker cannot load
 * @param what names the job in error messages
 */
export function offThread(
  start: () => Worker,
  request: { buffer: ArrayBuffer },
  here: () => Promise<Uint8Array>,
  signal: AbortSignal | undefined,
  what: string,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const aborted = (): ImageRecodeError =>
      new ImageRecodeError('aborted', 'The conversion was aborted.', { cause: signal?.reason });
    // The main thread cannot be interrupted, so an abort during this shows when it ends.
    const fallback = (): void => {
      Promise.resolve()
        .then(here)
        .then(
          (bytes) => (signal?.aborted ? reject(aborted()) : resolve(bytes)),
          (cause: unknown) =>
            reject(
              signal?.aborted
                ? aborted()
                : cause instanceof ImageRecodeError
                  ? cause
                  : new ImageRecodeError('encode-failed', `The ${what} failed.`, { cause }),
            ),
        );
    };
    let worker: Worker;
    try {
      worker = start();
    } catch {
      fallback();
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
      reject(aborted());
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
      const message = event.data;
      if (stopped) return; // a message that was already on its way
      if (message.type === 'ready') {
        // Only now give the buffer away: until the worker has loaded we may
        // still need it for the main-thread fallback.
        ready = true;
        worker.postMessage(request, [request.buffer]);
        return;
      }
      stop();
      if (message.type === 'done') resolve(new Uint8Array(message.buffer));
      else reject(message.code ? new ImageRecodeError(message.code, message.message) : new ImageRecodeError('encode-failed', `${what} failed: ${message.message}`));
    };
    worker.onerror = (event) => {
      event.preventDefault?.();
      if (stopped) return;
      stop();
      if (ready) {
        reject(new ImageRecodeError('encode-failed', `The ${what} worker crashed.`));
      } else {
        fallback();
      }
    };
  });
}
