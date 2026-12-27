// Converts a GIF off the main thread. Loaded only when it is needed.

import { ImageRecodeError } from '../errors.ts';
import { convertGifBytes } from './convert.ts';
import type { GifRequest, WorkerMessage } from './protocol.ts';

// Typed by hand: the DOM and WebWorker type libraries cannot be mixed.
interface WorkerScope {
  onmessage: ((event: MessageEvent<GifRequest>) => void) | null;
  postMessage(message: WorkerMessage, transfer?: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;

scope.onmessage = async (event) => {
  const { buffer, job } = event.data;
  try {
    const bytes = await convertGifBytes(new Uint8Array(buffer), job);
    // The source itself when nothing written was smaller: hand back a copy of what was given.
    const result = (bytes.buffer === buffer ? bytes.slice() : bytes).buffer as ArrayBuffer;
    scope.postMessage({ type: 'done', buffer: result }, [result]);
  } catch (error) {
    scope.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
      code: error instanceof ImageRecodeError ? error.code : undefined,
    });
  }
};
scope.postMessage({ type: 'ready' });
