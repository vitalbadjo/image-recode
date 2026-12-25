// Messages between the page and the encoder worker.

export interface EncodeRequest {
  /** RGBA pixels; the buffer is transferred to the worker. */
  buffer: ArrayBuffer;
  width: number;
  height: number;
  quality: number;
}

export type WorkerMessage =
  /** Sent once when the worker script has loaded. */
  | { type: 'ready' }
  | { type: 'done'; buffer: ArrayBuffer }
  | { type: 'error'; message: string };
