// Shrinks pixels off the main thread. Loaded only when it is needed.

import type { WorkerMessage } from '../offthread.ts';
import { resample } from './lanczos.ts';
import type { ResizeRequest } from './protocol.ts';

// Typed by hand: the DOM and WebWorker type libraries cannot be mixed.
interface WorkerScope {
  onmessage: ((event: MessageEvent<ResizeRequest>) => void) | null;
  postMessage(message: WorkerMessage, transfer?: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;

scope.onmessage = (event) => {
  const { buffer, sw, sh, dw, dh } = event.data;
  try {
    const result = resample(new Uint8Array(buffer), sw, sh, dw, dh).buffer;
    scope.postMessage({ type: 'done', buffer: result }, [result]);
  } catch (error) {
    scope.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
scope.postMessage({ type: 'ready' });
