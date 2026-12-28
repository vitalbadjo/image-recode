// Where the frames go: pictures of the output size into the animation
// writer. Used by the worker, and by the page itself when no worker starts.

import { VideoAnimator } from './encode.ts';
import { framePicture } from './pixels.ts';
import type { VideoWork } from './protocol.ts';

export class Sink {
  private readonly work: VideoWork;
  private readonly animator: VideoAnimator;
  /** An HDR frame was drawn with the browser's own colours. */
  browserColours = false;

  private constructor(work: VideoWork, animator: VideoAnimator) {
    this.work = work;
    this.animator = animator;
  }

  static async open(work: VideoWork): Promise<Sink> {
    // The WebP writer and its encoders are fetched only for WebP.
    const webp = work.job.to === 'webp' ? (await import('../gif/anim.ts')).WebpAnimWriter : null;
    return new Sink(work, new VideoAnimator(work.job, webp));
  }

  async frame(frame: VideoFrame, repeat: number): Promise<void> {
    const { canvas, browserColours } = await framePicture(frame, this.work.shape);
    if (browserColours) this.browserColours = true;
    this.pixels(canvas, repeat);
  }

  pixels(picture: Uint32Array, repeat: number): void {
    for (let i = 0; i < repeat; i++) this.animator.push(picture);
  }

  finish(): Uint8Array {
    return this.animator.finish();
  }
}
