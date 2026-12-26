// Runs the JPEG encoder off the main thread. Loaded only for `to: 'jpeg'`.

import { encodeJpeg } from './encode.ts';
import type { EncodeRequest, WorkerMessage } from './protocol.ts';

// Typed by hand: the DOM and WebWorker type libraries cannot be mixed.
interface WorkerScope {
  onmessage: ((event: MessageEvent<EncodeRequest>) => void) | null;
  postMessage(message: WorkerMessage, transfer?: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;

scope.onmessage = (event) => {
  const { buffer, width, height, quality, full } = event.data;
  try {
    const out = encodeJpeg({ data: new Uint8Array(buffer), width, height }, { quality, chroma: full ? '4:4:4' : '4:2:0' });
    // The file is a part of a larger buffer; only the part travels.
    const result = out.slice().buffer;
    scope.postMessage({ type: 'done', buffer: result }, [result]);
  } catch (error) {
    scope.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
scope.postMessage({ type: 'ready' });
