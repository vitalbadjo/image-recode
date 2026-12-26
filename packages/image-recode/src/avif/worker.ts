// Runs the AVIF encoder off the main thread.

import { encodeAvif } from './encode.ts';
import type { EncodeRequest, WorkerMessage } from './protocol.ts';

// Typed by hand: the DOM and WebWorker type libraries cannot be mixed.
interface WorkerScope {
  onmessage: ((event: MessageEvent<EncodeRequest>) => void) | null;
  postMessage(message: WorkerMessage, transfer?: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;

scope.onmessage = async (event) => {
  const { buffer, width, height, quality } = event.data;
  try {
    const out = await encodeAvif({ data: new Uint8Array(buffer), width, height }, { quality });
    const result = out.buffer as ArrayBuffer;
    scope.postMessage({ type: 'done', buffer: result }, [result]);
  } catch (error) {
    scope.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
scope.postMessage({ type: 'ready' });
