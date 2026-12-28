// Where the frames go: pictures of the output size into the animation
// writer. Used by the worker, and by the page itself when no worker starts.

import { VideoAnimator } from './encode.ts';
import { framePicture, takeSpent } from './pixels.ts';
import type { Timings, VideoWork } from './protocol.ts';

export class Sink {
  private readonly work: VideoWork;
  private readonly animator: VideoAnimator;
  /** An HDR frame was drawn with the browser's own colours. */
  browserColours = false;
  /** Milliseconds spent making the animation: palettes, changed areas, compression. */
  private encoding = 0;

  private constructor(work: VideoWork, animator: VideoAnimator) {
    this.work = work;
    this.animator = animator;
  }

  static async open(work: VideoWork): Promise<Sink> {
    // The WebP writer and its encoders are fetched only for WebP.
    const webp = work.job.to === 'webp' ? (await import('./webp.ts')).rebuilding((await import('../gif/anim.ts')).WebpAnimWriter) : null;
    return new Sink(work, new VideoAnimator(work.job, webp));
  }

  async frame(frame: VideoFrame, repeat: number): Promise<void> {
    const { canvas, browserColours } = await framePicture(frame, this.work.shape);
    if (browserColours) this.browserColours = true;
    this.pixels(canvas, repeat);
  }

  /** Pictures of the animation written so far. */
  get written(): number {
    return this.animator.frames;
  }

  pixels(picture: Uint32Array, repeat: number): void {
    const t = performance.now();
    for (let i = 0; i < repeat; i++) this.animator.push(picture);
    this.encoding += performance.now() - t;
  }

  finish(): Uint8Array {
    const t = performance.now();
    const bytes = this.animator.finish();
    this.encoding += performance.now() - t;
    return bytes;
  }

  /** Where the time went on this side; read once, after `finish`. */
  timings(): Omit<Timings, 'read'> {
    return { ...takeSpent(), encode: this.encoding };
  }
}
