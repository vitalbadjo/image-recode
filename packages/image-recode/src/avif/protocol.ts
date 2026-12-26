// Messages between the page and the AVIF encoder worker.

export interface EncodeRequest {
  /** RGBA pixels; the buffer is transferred to the worker. */
  buffer: ArrayBuffer;
  width: number;
  height: number;
  quality: number;
}

export type { WorkerMessage } from '../offthread.ts';
