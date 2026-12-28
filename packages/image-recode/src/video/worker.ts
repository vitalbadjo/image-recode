// Turns video frames into an animated GIF or WebP off the main thread.
// Loaded only when it is needed.

import { ImageRecodeError } from '../errors.ts';
import type { FromWorker, ToWorker } from './protocol.ts';
import { Sink } from './sink.ts';

// Typed by hand: the DOM and WebWorker type libraries cannot be mixed.
interface WorkerScope {
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
  postMessage(message: FromWorker, transfer?: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;

let sink: Promise<Sink> | null = null;
// Messages are handled one after another, in order.
let queue: Promise<void> = Promise.resolve();
let failed = false;

const fail = (error: unknown): void => {
  failed = true;
  scope.postMessage({
    type: 'error',
    message: error instanceof Error ? error.message : String(error),
    code: error instanceof ImageRecodeError ? error.code : undefined,
  });
};

scope.onmessage = (event) => {
  const message = event.data;
  queue = queue.then(async () => {
    if (failed) {
      if (message.type === 'frame') message.frame.close();
      return;
    }
    try {
      if (message.type === 'start') sink = Sink.open(message.work);
      else if (message.type === 'frame') {
        const open = await sink!;
        await open.frame(message.frame, message.repeat);
        scope.postMessage({ type: 'ack', written: open.written });
      } else if (message.type === 'pixels') {
        const open = await sink!;
        open.pixels(new Uint32Array(message.buffer), message.repeat);
        scope.postMessage({ type: 'ack', written: open.written });
      } else {
        const done = await sink!;
        const buffer = done.finish().buffer as ArrayBuffer;
        scope.postMessage({ type: 'done', buffer, browserColours: done.browserColours, timings: done.timings() }, [buffer]);
      }
    } catch (error) {
      if (message.type === 'frame') message.frame.close();
      fail(error);
    }
  });
};
scope.postMessage({ type: 'ready' });
