// Codes bands of an AVIF picture off the main thread, one after another; the
// page runs several of these at once. The module is made once per worker.

import { type Av1Module, encodeBand, instantiate } from './encode.ts';
import type { EncodeRequest, WorkerMessage } from './protocol.ts';

// Typed by hand: the DOM and WebWorker type libraries cannot be mixed.
interface WorkerScope {
  onmessage: ((event: MessageEvent<EncodeRequest>) => void) | null;
  postMessage(message: WorkerMessage, transfer?: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;
let av1: Promise<Av1Module> | undefined;

scope.onmessage = async (event) => {
  const { buffer, ...job } = event.data;
  try {
    av1 ??= instantiate();
    const { tiles, head } = encodeBand(await av1, job, new Uint8Array(buffer));
    const transfer = [tiles.buffer as ArrayBuffer, ...(head ? [head.buffer as ArrayBuffer] : [])];
    scope.postMessage({ type: 'done', tiles: transfer[0]!, head: transfer[1] }, transfer);
  } catch (error) {
    scope.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
scope.postMessage({ type: 'ready' });
