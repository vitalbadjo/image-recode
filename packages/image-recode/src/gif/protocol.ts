// Message from the page to the GIF worker.

import type { GifJob } from './convert.ts';

export interface GifRequest {
  /** The GIF file; the buffer is transferred to the worker. */
  buffer: ArrayBuffer;
  job: GifJob;
}

export type { WorkerMessage } from '../offthread.ts';
