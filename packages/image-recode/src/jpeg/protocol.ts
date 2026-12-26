// Messages between the page and the JPEG encoder worker.

export interface EncodeRequest {
  /** RGBA pixels; the buffer is transferred to the worker. */
  buffer: ArrayBuffer;
  width: number;
  height: number;
  quality: number;
  /** Colour at full resolution (4:4:4). */
  full: boolean;
}

export type { WorkerMessage } from '../offthread.ts';
