// Messages between the page and the AVIF encoder workers.

import type { BandJob } from './encode.ts';

/** One band to code: its rows of RGBA pixels, in a buffer that is transferred to the worker. */
export interface EncodeRequest extends BandJob {
  buffer: ArrayBuffer;
}

export type WorkerMessage =
  /** Sent once when the worker script has loaded. */
  | { type: 'ready' }
  /** The tiles of the band; for band 0 also the headers before all tiles. */
  | { type: 'done'; tiles: ArrayBuffer; head?: ArrayBuffer }
  | { type: 'error'; message: string };
