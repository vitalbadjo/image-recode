// Messages between the page and the video worker.

import type { ImageRecodeErrorCode } from '../errors.ts';
import type { VideoJob } from './encode.ts';
import type { Shape } from './pixels.ts';

export interface VideoWork {
  job: VideoJob;
  shape: Shape;
}

export type ToWorker =
  | { type: 'start'; work: VideoWork }
  /** A decoded frame (transferred), shown for `repeat` pictures in a row. */
  | { type: 'frame'; frame: VideoFrame; repeat: number }
  /** A picture of the output size, 0xAABBGGRR (the buffer is transferred). */
  | { type: 'pixels'; buffer: ArrayBuffer; repeat: number }
  | { type: 'end' };

export type FromWorker =
  | { type: 'ready' }
  /** One frame or picture has been taken in; another may be sent. */
  | { type: 'ack' }
  /** `browserColours`: an HDR frame was drawn with the browser's own colours, its curve could not be measured. */
  | { type: 'done'; buffer: ArrayBuffer; browserColours: boolean }
  | { type: 'error'; message: string; code?: ImageRecodeErrorCode };
