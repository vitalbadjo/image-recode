// The image-recode/gif entry: convertGif makes animated GIFs smaller, as GIF
// or as animated WebP, with every frame kept; convertVideo makes an animated
// GIF or WebP of a part of a video. The work is done in a worker.

import { ImageRecodeError } from '../errors.ts';
import { placeFrame as place } from './place.ts';
import { offThread } from '../offthread.ts';
import type { ResizeOptions } from '../types.ts';
import type { GifJob } from './convert.ts';
import type { GifRequest } from './protocol.ts';

export { ImageRecodeError, type ImageRecodeErrorCode } from '../errors.ts';
export type { ResizeFit, ResizeOptions } from '../types.ts';

export interface ConvertGifOptions {
  /** 'gif' keeps the format; 'webp' writes an animated WebP, usually much smaller. */
  to: 'gif' | 'webp';
  /**
   * 0..100, higher is better. Default 80. For GIF, 100 keeps every pixel
   * exactly; below it, colours may move a little where it does not show
   * (never on even areas). For WebP, 100 stores every frame without loss;
   * below it, each frame is stored lossy or lossless, whichever is smaller.
   */
  quality?: number;
  /** Change the size, as in convertImage: `{ width: 480 }` limits the width and keeps the proportions. */
  resize?: ResizeOptions;
  /**
   * For GIF, where colours are chosen anew (after resize): true scatters dots
   * of the frame's colours to show the shades between them, false takes the
   * nearest colour. Left out, the library decides: dots on smooth shading
   * (photos, video), none on even areas and text. Without new colours, and
   * for WebP, it changes nothing.
   */
  dither?: boolean;
  /** Abort the conversion; it then rejects with code 'aborted'. */
  signal?: AbortSignal;
}

/** Something to know about the result. The conversion itself succeeded. */
export type ConvertGifWarning =
  /** Nothing written came out smaller than the input, which is returned as it was. */
  | 'source-kept'
  /** `fit: 'cover'` asked for a size larger than the animation and `upscale` is off: it was cropped, not enlarged. */
  | 'resize-limited';

export interface ConvertGifResult {
  /** `file.type` matches `to`. */
  file: File;
  warnings: ConvertGifWarning[];
}

const fail = (message: string): never => {
  throw new ImageRecodeError('invalid-options', message);
};

function check(source: unknown, options: ConvertGifOptions, what: string, keys: RegExp): void {
  const blob = source as Partial<Blob> | null | undefined;
  if (!blob || typeof blob.arrayBuffer !== 'function' || typeof blob.size !== 'number') {
    fail(`The ${what} must be a File or a Blob; for a URL use \`await (await fetch(url)).blob()\`.`);
  }
  if (!options || typeof options !== 'object' || (options.to !== 'gif' && options.to !== 'webp')) fail("`to` must be 'gif' or 'webp'.");
  for (const key in options) {
    if (!keys.test(key)) fail(`Unknown option \`${key}\`.`);
  }
  const { quality, resize, dither, signal } = options;
  if (quality !== undefined && !(typeof quality === 'number' && quality >= 0 && quality <= 100)) fail('`quality` must be a number from 0 to 100.');
  if (dither !== undefined && typeof dither !== 'boolean') fail('`dither` must be true or false.');
  if (resize !== undefined) {
    const size = (value: unknown): boolean => value === undefined || (Number.isInteger(value) && (value as number) > 0);
    const { width, height, fit = 'inside', upscale } = resize ?? {};
    const exact = fit === 'cover' || fit === 'contain';
    if (
      !resize ||
      typeof resize !== 'object' ||
      !size(width) ||
      !size(height) ||
      (!exact && fit !== 'inside') ||
      !(exact ? width && height : width || height) ||
      (upscale !== undefined && typeof upscale !== 'boolean')
    ) {
      fail("`resize` needs whole pixel sizes above 0: one side for fit 'inside', both for 'cover' and 'contain'.");
    }
    for (const key in resize) if (!/^(width|height|fit|upscale)$/.test(key)) fail(`Unknown option \`${key}\`.`);
  }
  const s = signal as Partial<AbortSignal> | null | undefined;
  if (s !== undefined && (!s || typeof s.addEventListener !== 'function' || typeof s.aborted !== 'boolean')) fail('`signal` must be an AbortSignal.');
}

const aborted = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) throw new ImageRecodeError('aborted', 'The conversion was aborted.', { cause: signal.reason });
};

/**
 * Make an animated GIF smaller, as GIF or as animated WebP, frames and
 * timing kept:
 *
 *     const { file } = await convertGif(input.files[0], { to: 'webp' });
 *
 * GIF frames are rewritten to hold only what changes, with their own colour
 * table where that is smaller; the result is never larger than the input.
 * WebP frames are stored lossy or lossless, whichever is smaller. Runs in a
 * worker. A file that is not a GIF rejects with 'unsupported-format', a
 * damaged one with 'decode-failed', one past the limits with 'too-large'.
 */
export async function convertGif(source: Blob, options: ConvertGifOptions): Promise<ConvertGifResult> {
  check(source, options, 'GIF', /^(to|quality|resize|dither|signal)$/);
  const { to, signal, resize } = options;
  aborted(signal);
  const input = new Uint8Array(await source.arrayBuffer());
  aborted(signal);
  // 'GIF8': decode.ts checks the rest, in the worker, so that this side does not load the reader.
  if (input[0] !== 0x47 || input[1] !== 0x49 || input[2] !== 0x46 || input[3] !== 0x38) throw new ImageRecodeError('unsupported-format', 'convertGif reads GIF files only.');
  const job: GifJob = { to, quality: options.quality ?? 80, resize, dither: options.dither ?? 'auto' };
  const length = input.length;
  const width = input[6] | (input[7] << 8);
  const height = input[8] | (input[9] << 8);
  const request: GifRequest = { buffer: input.buffer as ArrayBuffer, job };
  const bytes = await offThread(
    () => new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }),
    request,
    async () => (await import('./convert.ts')).convertGifBytes(input, job),
    signal,
    'GIF conversion',
  );
  aborted(signal);
  const warnings: ConvertGifWarning[] = [];
  // Only an unchanged GIF comes back as long as it went in: anything written is shorter.
  if (to === 'gif' && !resize && bytes.length === length) warnings.push('source-kept');
  if (resize && place(width, height, resize).limited) warnings.push('resize-limited');
  const name = 'name' in source && typeof source.name === 'string' && source.name ? source.name.replace(/\.[^./\\]+$/, '') : 'animation';
  return { file: new File([bytes as Uint8Array<ArrayBuffer>], `${name}.${to}`, { type: `image/${to}` }), warnings };
}

export interface ConvertVideoOptions {
  /** 'gif', or 'webp': an animated WebP, about a third of the size for the same picture. */
  to: 'gif' | 'webp';
  /** Seconds from the start of the video where the animation starts. Default 0. */
  start?: number;
  /** Seconds from the start of the video where it ends. Default: the end of the video. */
  end?: number;
  /** Pictures per second, above 0, at most 30. Default 10. */
  fps?: number;
  /**
   * The size, as in convertImage. Default `{ width: 480, height: 480 }`: the
   * longer side at most 480 pixels, never enlarged. At most 1280 a side.
   */
  resize?: ResizeOptions;
  /** 0..100, higher is better. Default 80; the same number gives about the same picture in GIF and WebP. */
  quality?: number;
  /** For GIF: true scatters dots of the palette on all shading, false on none. Left out: on smooth shading only. */
  dither?: boolean;
  /** Abort the conversion; it then rejects with code 'aborted'. */
  signal?: AbortSignal;
}

/** Something to know about the result. The conversion itself succeeded. */
export type ConvertVideoWarning =
  /** `fit: 'cover'` asked for a size larger than the video and `upscale` is off: it was cropped, not enlarged. */
  | 'resize-limited'
  /** HDR video whose colours this browser would not let the library read: they are the browser's own, often darker. */
  | 'browser-colours';

export interface ConvertVideoResult {
  /** `file.type` matches `to`. */
  file: File;
  width: number;
  height: number;
  /** Pictures in the animation (repeated ones included): (end − start) × fps, rounded up. */
  frames: number;
  /** How the frames were read: 'webcodecs' (MP4 and QuickTime the browser decodes), or 'video' (seeking a <video>). */
  reader: 'webcodecs' | 'video';
  warnings: ConvertVideoWarning[];
  /**
   * Where the time went, in milliseconds: reading and decoding the frames,
   * turning their colours into sRGB, scaling them, making the animation.
   * Reading runs beside the other three, which run in the worker, so they do
   * not add up to the whole time.
   */
  timings: { read: number; colour: number; resize: number; encode: number };
}

const time = (value: unknown, name: string): void => {
  if (value !== undefined && !(typeof value === 'number' && Number.isFinite(value) && value >= 0)) fail(`\`${name}\` must be a number of seconds, 0 or more.`);
};

/**
 * Make an animated GIF or WebP of a part of a video:
 *
 *     const { file } = await convertVideo(input.files[0], { to: 'webp', start: 2, end: 6 });
 *
 * MP4 and QuickTime (H.264, HEVC, AV1, VP9) are read by this library and
 * decoded with WebCodecs where the browser has it; anything else the browser
 * plays (WebM) is read by seeking a <video>. HDR video (HLG, PQ, as phones
 * record it) gets the same colours in every browser where they can be read.
 * At most 60 seconds, 600 pictures, 30 a second and 1280 pixels a side: past
 * them it rejects with 'too-large' before it starts, nothing is cut short.
 * Runs in a worker. A file the browser cannot play rejects with
 * 'unsupported-format', a damaged one with 'decode-failed'.
 */
export async function convertVideo(source: Blob, options: ConvertVideoOptions): Promise<ConvertVideoResult> {
  check(source, options, 'video', /^(to|start|end|fps|quality|resize|dither|signal)$/);
  const { to, start, end, fps = 10, resize = { width: 480, height: 480 }, signal } = options;
  time(start, 'start');
  time(end, 'end');
  if (start !== undefined && end !== undefined && !(end > start)) fail('`end` must be after `start`.');
  if (!(typeof fps === 'number' && fps > 0 && fps <= 30)) fail('`fps` must be a number above 0, at most 30.');
  if ((resize.width ?? 0) > 1280 || (resize.height ?? 0) > 1280) fail('`resize` takes at most 1280 pixels a side for video.');
  aborted(signal);
  const { runVideo } = await import('../video/run.ts');
  const done = await runVideo(source, { to, start, end, fps, resize, quality: options.quality ?? 80, dither: options.dither ?? 'auto', signal });
  aborted(signal);
  const warnings: ConvertVideoWarning[] = [];
  if (done.limited) warnings.push('resize-limited');
  if (done.browserColours) warnings.push('browser-colours');
  const name = 'name' in source && typeof source.name === 'string' && source.name ? source.name.replace(/\.[^./\\]+$/, '') : 'video';
  return {
    file: new File([done.bytes as Uint8Array<ArrayBuffer>], `${name}.${to}`, { type: `image/${to}` }),
    width: done.width,
    height: done.height,
    frames: done.frames,
    reader: done.reader,
    warnings,
    timings: done.timings,
  };
}
