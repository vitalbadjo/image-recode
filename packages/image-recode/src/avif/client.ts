// Page side of the AVIF encoder: cut the picture into bands, let up to four
// workers code them, put the tiles together and wrap them in the file.
// Loaded only for `to: 'avif'`; the module itself comes with the workers.

import { ImageRecodeError } from '../errors.ts';
import type { Surface } from '../native.ts';
import { packAvif, type AvifParts } from './container.ts';
import { assemble, bandsOf, opaque, pictureFor, settings, type AvifOptions, type BandJob } from './layout.ts';
import type { EncodeRequest, WorkerMessage } from './protocol.ts';

/** Workers at most: more gave little on 12 million pixels, and each holds its own module. */
export const MOST_WORKERS = 4;

/**
 * The smallest module that uses a SIMD instruction (i8x16.splat of a
 * constant), to ask the browser whether it runs such code.
 */
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 8, 1, 6, 0, 65, 0, 253, 15, 11]);

/**
 * Whether this browser can run the WebAssembly version: SIMD, and
 * DecompressionStream for the module. Elsewhere the JavaScript version runs.
 * (A page whose policy forbids WebAssembly says so only when it is compiled.)
 */
export function supported(): boolean {
  try {
    return typeof DecompressionStream === 'function' && WebAssembly.validate(SIMD_PROBE);
  } catch {
    return false;
  }
}

const aborted = (signal: AbortSignal | undefined): ImageRecodeError =>
  new ImageRecodeError('aborted', 'The conversion was aborted.', { cause: signal?.reason });

/** A failure the module reported, as this library's error. */
const failed = (message: string): ImageRecodeError =>
  /memory/.test(message)
    ? new ImageRecodeError('too-large', `The AVIF encoder ran out of memory for this image (${message}). Set resize.`)
    : new ImageRecodeError(
        'encode-failed',
        /Content.Security/i.test(message)
          ? `The page's Content-Security-Policy does not allow WebAssembly, and the JavaScript version of the AVIF encoder did not load either: add 'wasm-unsafe-eval' to script-src (${message})`
          : `AVIF encoder failed: ${message}`,
      );

/**
 * Encode RGBA pixels as AVIF. The bands go to up to `most` workers (four,
 * and never more than the device has cores); a picture of one band uses one.
 * The bytes are the same whatever the number. When no worker can start (a
 * strict CSP, a bundler that does not know the `new URL(..., import.meta.url)`
 * pattern) the picture is coded on this thread instead. An abort stops every
 * worker.
 */
export function encodeOffThread(
  pixels: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  quality: number,
  signal?: AbortSignal,
  most = MOST_WORKERS,
  chroma?: AvifOptions['chroma'],
): Promise<Uint8Array> {
  const starts = bandsOf(width, height);
  const jobs: BandJob[] = [];
  const pictures = opaque(pixels) ? [false] : [false, true];
  // Chosen once from the whole picture: every band codes with the same tools and weights.
  const { tools, mean } = pictureFor(pixels, width, height, { quality, chroma });
  for (const grey of pictures) for (let band = 0; band < starts.length - 1; band++) jobs.push({ width, height, ...settings({ quality }, grey), band, grey, tools, mean });
  const cores = (typeof navigator === 'object' && navigator.hardwareConcurrency) || 1;
  const count = Math.max(1, Math.min(most, cores, jobs.length));

  return new Promise((resolve, reject) => {
    const workers: Worker[] = [];
    const holding = new Map<Worker, number>(); // the job each worker has
    const tiles: Uint8Array[] = [];
    const heads: Uint8Array[] = [];
    let next = 0;
    let done = 0;
    let ready = 0;
    let stopped = false;
    const stop = (): void => {
      stopped = true;
      for (const worker of workers) worker.terminate();
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      stop();
      reject(aborted(signal));
    };
    const fail = (error: ImageRecodeError): void => {
      stop();
      reject(error);
    };
    // The main thread cannot be interrupted, so an abort during this shows when it ends.
    const here = (): void => {
      stop();
      import('./encode.ts')
        .then(({ encodeAvif }) => encodeAvif({ data: pixels, width, height }, { quality, chroma }))
        .then(
          (bytes) => (signal?.aborted ? reject(aborted(signal)) : resolve(bytes)),
          (cause: unknown) => reject(signal?.aborted ? aborted(signal) : failed(cause instanceof Error ? cause.message : String(cause))),
        );
    };
    const give = (worker: Worker): void => {
      const index = next++;
      const job = jobs[index];
      if (!job) {
        worker.terminate();
        return;
      }
      // A copy of the band's rows: the page keeps the whole picture, each worker holds only its band.
      const rows = pixels.slice(starts[job.band]! * width * 4, starts[job.band + 1]! * width * 4);
      const request: EncodeRequest = { ...job, buffer: rows.buffer as ArrayBuffer };
      holding.set(worker, index);
      worker.postMessage(request, [request.buffer]);
    };
    const finish = (): void => {
      stop();
      const bands = starts.length - 1;
      const parts: AvifParts = { width, height, color: { obus: assemble(heads[0]!, tiles.slice(0, bands)) } };
      if (pictures.length > 1) parts.alpha = { obus: assemble(heads[1]!, tiles.slice(bands)) };
      resolve(packAvif(parts));
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    for (let i = 0; i < count; i++) {
      let worker: Worker;
      try {
        worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
      } catch {
        if (!workers.length) here();
        break;
      }
      workers.push(worker);
      let started = false;
      worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
        const message = event.data;
        if (stopped) return; // a message that was already on its way
        if (message.type === 'ready') {
          started = true;
          ready++;
          give(worker);
        } else if (message.type === 'done') {
          const index = holding.get(worker)!;
          tiles[index] = new Uint8Array(message.tiles);
          if (message.head) heads[jobs[index]!.grey ? 1 : 0] = new Uint8Array(message.head);
          if (++done === jobs.length) finish();
          else give(worker);
        } else {
          fail(failed(message.message));
        }
      };
      worker.onerror = (event) => {
        event.preventDefault?.();
        if (stopped) return;
        if (started) {
          fail(new ImageRecodeError('encode-failed', 'An AVIF encoder worker crashed.'));
          return;
        }
        // It never loaded: the others carry on, and if none can, this thread does the work.
        worker.terminate();
        workers.splice(workers.indexOf(worker), 1);
        if (!workers.length && !ready) here();
      };
    }
  });
}

/**
 * Encode what is on the canvas as AVIF, off the main thread. Throws when this
 * browser cannot run the encoder, and on abort (signal) as 'aborted'.
 */
export async function encodeSurface(surface: Surface, quality: number, chroma: unknown, signal: AbortSignal | undefined): Promise<Blob> {
  // Checked here and not with the other options: the core has no room for it.
  if (chroma !== undefined && chroma !== '4:2:0' && chroma !== '4:4:4') {
    throw new ImageRecodeError('invalid-options', "`chroma` must be '4:2:0' or '4:4:4'.");
  }
  const { width, height } = surface;
  if (width > 65536 || height > 65536) {
    throw new ImageRecodeError('too-large', `AV1 stores at most 65536 pixels per side; this image is ${width}x${height}. Set resize.`);
  }
  let pixels: Uint8ClampedArray;
  try {
    pixels = surface.context.getImageData(0, 0, width, height).data;
  } catch (cause) {
    throw new ImageRecodeError('too-large', 'The browser could not read the pixels of this image.', { cause });
  }
  if (signal?.aborted) throw aborted(signal);
  const bytes = await encodeOffThread(pixels, width, height, quality, signal, MOST_WORKERS, chroma);
  return new Blob([bytes as Uint8Array<ArrayBuffer>]);
}
