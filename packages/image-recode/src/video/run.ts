// convertVideo on the page: read the file, pick the frames, hand them to the
// worker, which makes the animation. Loaded only by convertVideo.
//
// Frames come from WebCodecs where the browser decodes the track this
// library found in an MP4 or QuickTime file; otherwise (WebM, a codec the
// browser decodes only in <video>, a file this reader does not understand,
// a browser without WebCodecs) from a <video> element, seeked to each time.

import { ImageRecodeError } from '../errors.ts';
import { placeFrame, type Placement } from '../gif/place.ts';
import type { ConvertVideoResult, ConvertVideoWarning } from '../gif/index.ts';
import type { ResizeOptions } from '../types.ts';
import { hdrTransfer, type Transfer } from './colour.ts';
import { blobSource, readMp4, type Source, type VideoTrack } from './mp4.ts';
import type { FromWorker, Timings, ToWorker, VideoWork } from './protocol.ts';

/** Largest output side, pictures per second, seconds and pictures. */
export const VIDEO_LIMITS = { side: 1280, fps: 30, seconds: 60, frames: 600 } as const;

export interface VideoRequest {
  to: 'gif' | 'webp';
  fps: number;
  resize: ResizeOptions;
  quality: number;
  dither: boolean | 'auto';
  signal?: AbortSignal;
  start?: number;
  end?: number;
  onProgress?: (done: number, total: number) => void;
}

export interface VideoOutcome {
  bytes: Uint8Array;
  width: number;
  height: number;
  frames: number;
  reader: 'webcodecs' | 'video';
  browserColours: boolean;
  limited: boolean;
  timings: Timings;
}

const aborted = (signal: AbortSignal | undefined): ImageRecodeError => new ImageRecodeError('aborted', 'The conversion was aborted.', { cause: signal?.reason });
const check = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) throw aborted(signal);
};

// The coded size matters: without it Chrome 158 fails on small videos (64x48 H.264) with "Decoding error".
const config = (track: VideoTrack): VideoDecoderConfig => ({ codec: track.codec, description: track.description, ...(track.width > 0 && track.height > 0 ? { codedWidth: track.width, codedHeight: track.height } : {}), optimizeForLatency: false });

export async function runVideo(file: Blob, request: VideoRequest): Promise<VideoOutcome> {
  const { signal, onProgress } = request;
  if (onProgress !== undefined && typeof onProgress !== 'function') throw new ImageRecodeError('invalid-options', '`onProgress` must be a function.');
  const source = blobSource(file);
  let track: VideoTrack | null = null;
  let damage: unknown = null;
  try {
    track = await readMp4(source);
  } catch (error) {
    if (error instanceof ImageRecodeError && error.code === 'too-large') throw error;
    damage = error;
  }
  check(signal);
  let decodes = false;
  if (track && typeof VideoDecoder !== 'undefined') {
    try {
      decodes = (await VideoDecoder.isConfigSupported(config(track))).supported === true;
    } catch {
      decodes = false;
    }
  }
  check(signal);

  let video: HTMLVideoElement | null = null;
  let url = '';
  try {
    let duration: number;
    let width: number;
    let height: number;
    if (decodes && track) {
      duration = track.duration;
      const turned = track.rotation === 90 || track.rotation === 270;
      width = turned ? track.height : track.width;
      height = turned ? track.width : track.height;
    } else {
      if (typeof document === 'undefined') throw new ImageRecodeError('unsupported-format', 'This browser cannot decode this video here.');
      url = URL.createObjectURL(file);
      video = await open(url, signal, damage);
      duration = await length(video, signal);
      width = video.videoWidth;
      height = video.videoHeight;
    }
    if (!(duration > 0) || !(width > 0) || !(height > 0)) throw damage instanceof ImageRecodeError ? damage : new ImageRecodeError('decode-failed', 'This video has no pictures.');

    // What is asked for, checked before any frame is read: nothing is cut short quietly.
    const start = request.start ?? 0;
    const end = Math.min(request.end ?? duration, duration);
    if (!(start < end)) {
      throw new ImageRecodeError('invalid-options', `\`start\` (${start} s) must be before \`end\` and before the end of the video (${round(duration)} s).`);
    }
    const seconds = end - start;
    if (seconds > VIDEO_LIMITS.seconds + 1e-6) {
      throw new ImageRecodeError('too-large', `This part of the video lasts ${round(seconds)} s; convertVideo takes at most ${VIDEO_LIMITS.seconds} s. Set \`start\` and \`end\`.`);
    }
    const count = Math.max(1, Math.ceil(seconds * request.fps - 1e-6));
    if (count > VIDEO_LIMITS.frames) {
      throw new ImageRecodeError('too-large', `${round(seconds)} s at ${request.fps} pictures a second makes ${count} pictures; convertVideo makes at most ${VIDEO_LIMITS.frames}. Lower \`fps\` or shorten the part.`);
    }
    const spot = placeFrame(width, height, request.resize);
    if (spot.width > VIDEO_LIMITS.side || spot.height > VIDEO_LIMITS.side) {
      throw new ImageRecodeError('too-large', `The animation would be ${spot.width}x${spot.height}; convertVideo makes at most ${VIDEO_LIMITS.side} pixels a side. Set \`resize\`.`);
    }
    const targets: number[] = [];
    for (let k = 0; k < count; k++) targets.push(start + k / request.fps);

    const transfer: Transfer | null = hdrTransfer(track?.colour?.transfer);
    const work: VideoWork = {
      job: { to: request.to, width: spot.width, height: spot.height, fps: request.fps, quality: request.quality, dither: request.dither },
      shape: { rotation: video ? 0 : (track?.rotation ?? 0), spot, transfer, fullRange: track?.colour?.fullRange ?? false },
    };
    // Each count once, in order; what the caller's function throws is its own affair.
    let told = -1;
    const progress = (written: number): void => {
      if (written <= told) return;
      told = written;
      try {
        onProgress?.(written, count);
      } catch {
        // The conversion goes on.
      }
    };
    progress(0);
    const channel = await connect(work, signal, progress);
    try {
      // Reading: the time on this side, without the waits for the worker to take a frame.
      let waited = 0;
      const timed = <A extends unknown[]>(send: (...args: A) => Promise<void>) => async (...args: A): Promise<void> => {
        const t = performance.now();
        await send(...args);
        waited += performance.now() - t;
      };
      const paced: Channel = { ...channel, frame: timed(channel.frame), pixels: timed(channel.pixels) };
      const t0 = performance.now();
      if (video) await seekFrames(video, targets, duration, spot, transfer, paced, signal);
      else await decodeFrames(source, track!, targets, paced, signal);
      const read = performance.now() - t0 - waited;
      const done = await channel.finish();
      progress(count);
      // Pictures made on this side (from a <video>, or where frames cannot go to a worker).
      const here = pixelsHere?.takeSpent();
      const timings = { read, colour: done.timings.colour + (here?.colour ?? 0), resize: done.timings.resize + (here?.resize ?? 0), encode: done.timings.encode };
      return { bytes: done.bytes, width: spot.width, height: spot.height, frames: count, reader: video ? 'video' : 'webcodecs', browserColours: done.browserColours, limited: spot.limited, timings };
    } finally {
      channel.close();
    }
  } finally {
    if (video) {
      video.removeAttribute('src');
      video.load();
    }
    if (url) URL.revokeObjectURL(url);
  }
}

/** convertVideo once its options are checked: the animation, then the result as the caller gets it. */
export async function videoResult(source: Blob, request: VideoRequest): Promise<ConvertVideoResult> {
  const done = await runVideo(source, request);
  check(request.signal);
  const warnings: ConvertVideoWarning[] = [];
  if (done.limited) warnings.push('resize-limited');
  if (done.browserColours) warnings.push('browser-colours');
  const name = 'name' in source && typeof source.name === 'string' && source.name ? source.name.replace(/\.[^./\\]+$/, '') : 'video';
  const { to } = request;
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

const round = (s: number): number => Math.round(s * 100) / 100;

/** Pictures made on this side: from a <video>, or where frames cannot go to a worker. Loaded only then. */
let pixelsHere: typeof import('./pixels.ts') | null = null;
const pixelsModule = async (): Promise<typeof import('./pixels.ts')> => (pixelsHere ??= await import('./pixels.ts'));

// ---- The worker -------------------------------------------------------------

interface Channel {
  /** Resolves when another may be sent. */
  frame(frame: VideoFrame, repeat: number): Promise<void>;
  pixels(picture: Uint32Array, repeat: number): Promise<void>;
  finish(): Promise<Finished>;
  close(): void;
}

interface Finished {
  bytes: Uint8Array;
  browserColours: boolean;
  timings: Omit<Timings, 'read'>;
}

/** Frames on their way to the worker at most. */
const IN_FLIGHT = 2;

/** `progress` gets the number of pictures written so far, as the worker reports it. */
function connect(work: VideoWork, signal: AbortSignal | undefined, progress: (written: number) => void): Promise<Channel> {
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    } catch {
      here(work, progress).then(resolve, reject);
      return;
    }
    let ready = false;
    let flying = 0;
    let failure: ImageRecodeError | null = null;
    const waiting: (() => void)[] = [];
    let finished: ((value: Finished) => void) | null = null;
    let failFinish: ((error: unknown) => void) | null = null;
    const wake = (): void => {
      while (waiting.length && (failure || flying < IN_FLIGHT)) waiting.shift()!();
    };
    const fail = (error: ImageRecodeError): void => {
      if (failure) return;
      failure = error;
      worker.terminate();
      wake();
      failFinish?.(error);
    };
    const onAbort = (): void => fail(aborted(signal));
    signal?.addEventListener('abort', onAbort, { once: true });
    const send = async (message: ToWorker, transfer: Transferable[]): Promise<void> => {
      if (failure) throw failure;
      flying++;
      worker.postMessage(message, transfer);
      if (flying >= IN_FLIGHT) await new Promise<void>((r) => waiting.push(r));
      if (failure) throw failure;
    };
    const channel: Channel = {
      async frame(frame, repeat) {
        try {
          await send({ type: 'frame', frame, repeat }, [frame as unknown as Transferable]);
        } catch (error) {
          if (failure || !(error instanceof DOMException && error.name === 'DataCloneError')) {
            frame.close();
            throw error;
          }
          // Frames cannot go to workers in this browser: they become pictures here.
          flying--;
          const { canvas } = await (await pixelsModule()).framePicture(frame, work.shape);
          await channel.pixels(canvas, repeat);
        }
      },
      pixels(picture, repeat) {
        const buffer = picture.buffer as ArrayBuffer;
        return send({ type: 'pixels', buffer, repeat }, [buffer]);
      },
      finish() {
        return new Promise((ok, no) => {
          if (failure) return no(failure);
          finished = ok;
          failFinish = no;
          worker.postMessage({ type: 'end' } satisfies ToWorker);
        });
      },
      close() {
        signal?.removeEventListener('abort', onAbort);
        worker.terminate();
      },
    };
    worker.onmessage = (event: MessageEvent<FromWorker>) => {
      const message = event.data;
      if (message.type === 'ready') {
        ready = true;
        worker.postMessage({ type: 'start', work } satisfies ToWorker);
        resolve(channel);
      } else if (message.type === 'ack') {
        flying--;
        progress(message.written);
        wake();
      } else if (message.type === 'done') {
        finished?.({ bytes: new Uint8Array(message.buffer), browserColours: message.browserColours, timings: message.timings });
      } else {
        fail(message.code ? new ImageRecodeError(message.code, message.message) : new ImageRecodeError('encode-failed', `Video conversion failed: ${message.message}`));
      }
    };
    worker.onerror = (event) => {
      event.preventDefault?.();
      if (!ready) {
        worker.terminate();
        signal?.removeEventListener('abort', onAbort);
        here(work, progress).then(resolve, reject);
      } else fail(new ImageRecodeError('encode-failed', 'The video conversion worker crashed.'));
    };
  });
}

/** The same work on the main thread, when no worker starts (a strict CSP, a bundler that drops the worker). */
async function here(work: VideoWork, progress: (written: number) => void): Promise<Channel> {
  const sink = await (await import('./sink.ts')).Sink.open(work);
  return {
    frame: async (frame, repeat) => {
      await sink.frame(frame, repeat);
      progress(sink.written);
    },
    pixels: async (picture, repeat) => {
      sink.pixels(picture, repeat);
      progress(sink.written);
    },
    finish: async () => {
      const bytes = sink.finish();
      return { bytes, browserColours: sink.browserColours, timings: sink.timings() };
    },
    close: () => {},
  };
}

// ---- WebCodecs --------------------------------------------------------------

/**
 * Decode what the times need and send, for each decoded frame, how many of
 * the times it is the frame on screen for: the frame shown at time t is the
 * last one that starts at or before t.
 */
async function decodeFrames(source: Source, track: VideoTrack, targets: number[], channel: Channel, signal: AbortSignal | undefined): Promise<void> {
  const { samples } = track;
  // The samples each time needs: the last to show at or before it, back to the key picture before it.
  const byTime = samples.map((_, i) => i).sort((a, b) => samples[a].time - samples[b].time);
  const wanted = new Uint8Array(samples.length);
  const keyBefore = new Int32Array(samples.length);
  for (let i = 0, key = 0; i < samples.length; i++) {
    if (samples[i].key) key = i;
    keyBefore[i] = key;
  }
  let j = 0;
  let first = samples.length;
  let last = -1;
  for (const t of targets) {
    while (j + 1 < byTime.length && samples[byTime[j + 1]].time <= t + 1e-4) j++;
    first = Math.min(first, byTime[j]);
    last = Math.max(last, byTime[j]);
  }
  // Everything in between, from the key picture before the first: after an open-GOP key picture (HEVC CRA)
  // the pictures shown before it refer to pictures decoded before it. So one key picture earlier still.
  let from = keyBefore[first];
  if (from > 0 && !samples[from].key) from = 0;
  if (from > 0) from = keyBefore[from - 1];
  for (let i = from; i <= last; i++) wanted[i] = 1;

  let failure: unknown = null;
  let held: VideoFrame | null = null;
  let next = 0; // the first time not yet given a frame
  const queue: { frame: VideoFrame; repeat: number }[] = [];
  /** A frame came out: the one held is on screen for the times before it. */
  const arrived = (frame: VideoFrame): void => {
    const ts = frame.timestamp;
    if (held) {
      let repeat = 0;
      while (next < targets.length && Math.round(targets[next] * 1e6) < ts - 100) {
        next++;
        repeat++;
      }
      if (repeat) queue.push({ frame: held, repeat });
      else held.close();
    }
    held = frame;
  };
  // A decoder that stops giving frames (Safari, a page in the background) is not waited for forever.
  let lastOutput = performance.now();
  const STALL = 20000;
  const stalled = (): boolean => {
    if (performance.now() - lastOutput < STALL) return false;
    failure ??= new Error(`no frame came out for ${STALL / 1000} s`);
    return true;
  };
  const decoder = new VideoDecoder({
    output: (frame) => {
      lastOutput = performance.now();
      if (failure) frame.close();
      else arrived(frame);
    },
    error: (error) => {
      failure ??= error;
    },
  });
  try {
    decoder.configure(config(track));
    const drain = async (): Promise<void> => {
      while (queue.length) {
        const item = queue.shift()!;
        try {
          await channel.frame(item.frame, item.repeat);
        } catch (error) {
          for (const rest of queue) rest.frame.close();
          queue.length = 0;
          throw error;
        }
      }
    };
    for (let i = 0; i < samples.length; i++) {
      if (!wanted[i]) continue;
      check(signal);
      if (failure) break;
      await drain();
      // Only the time spent waiting on the decoder counts, not the time the worker took.
      lastOutput = performance.now();
      while (decoder.decodeQueueSize > 3 && !failure && !stalled()) await new Promise((r) => setTimeout(r, 1));
      if (failure || decoder.state === 'closed') break;
      const s = samples[i];
      const data = await source.read(s.offset, s.size);
      // The decoder may have failed and closed while the sample was read.
      if (failure || (decoder.state as CodecState) === 'closed') break;
      try {
        decoder.decode(new EncodedVideoChunk({ type: s.key ? 'key' : 'delta', timestamp: Math.round(s.time * 1e6), data }));
      } catch (error) {
        failure ??= error;
        break;
      }
    }
    if (!failure && decoder.state !== 'closed') {
      lastOutput = performance.now();
      let watch: ReturnType<typeof setInterval> | undefined;
      const watchdog = new Promise<void>((resolve) => {
        watch = setInterval(() => (stalled() || signal?.aborted) && resolve(), 250);
      });
      await Promise.race([decoder.flush().catch((error: unknown) => (failure ??= error)), watchdog]);
      clearInterval(watch);
      check(signal);
    }
    if (failure || decoder.state === 'closed') {
      throw new ImageRecodeError('decode-failed', `This video file is damaged: the browser cannot decode it (${failure instanceof Error ? failure.message : 'decoder closed'}).`, { cause: failure });
    }
    // The last frame is on screen for every time left.
    if (held) {
      const repeat = targets.length - next;
      if (repeat > 0) queue.push({ frame: held, repeat });
      else (held as VideoFrame).close();
      held = null;
      next = targets.length;
    }
    await drain();
    if (next < targets.length) throw new ImageRecodeError('decode-failed', 'This video file is damaged: no picture came out of it.');
  } finally {
    for (const item of queue) item.frame.close();
    (held as VideoFrame | null)?.close();
    if (decoder.state !== 'closed') decoder.close();
  }
}

// ---- <video> ----------------------------------------------------------------

function open(url: string, signal: AbortSignal | undefined, damage: unknown): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';
    // A damaged file may give neither a picture nor an error: a file in memory that shows nothing in 15 s is taken for damaged.
    const timer = setTimeout(() => end(new ImageRecodeError('decode-failed', 'This video shows no picture: it may be damaged.', { cause: damage })), 15000);
    const onAbort = (): void => end(aborted(signal));
    const end = (error?: ImageRecodeError): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      video.onloadeddata = video.onerror = null;
      if (error) reject(error);
      else resolve(video);
    };
    video.onloadeddata = () => {
      video.pause();
      end();
    };
    video.onerror = () => end(damage instanceof ImageRecodeError ? damage : new ImageRecodeError('unsupported-format', 'This browser cannot open this video.'));
    signal?.addEventListener('abort', onAbort, { once: true });
    video.src = url;
    // iOS Safari may load nothing of a video that has not played, and then sends neither loadeddata nor seeked.
    // Muted and inline it may play without a tap: started and stopped at once, it loads.
    video.play()?.then(() => video.pause(), () => {});
  });
}

/** Whether the event came within `ms`; false also on abort, which the caller then reports. */
const once = (target: HTMLVideoElement, name: string, ms: number, signal: AbortSignal | undefined): Promise<boolean> =>
  new Promise((resolve) => {
    const finish = (came: boolean): void => {
      clearTimeout(timer);
      target.removeEventListener(name, done);
      signal?.removeEventListener('abort', stop);
      resolve(came);
    };
    const done = (): void => finish(true);
    const stop = (): void => finish(false);
    const timer = setTimeout(stop, ms);
    target.addEventListener(name, done, { once: true });
    signal?.addEventListener('abort', stop, { once: true });
  });

/** The duration; some WebM files say Infinity until the end has been seen. */
async function length(video: HTMLVideoElement, signal: AbortSignal | undefined): Promise<number> {
  if (Number.isFinite(video.duration)) return video.duration;
  const seeked = once(video, 'seeked', 10000, signal);
  video.currentTime = 1e101;
  await seeked;
  check(signal);
  const duration = Number.isFinite(video.duration) ? video.duration : video.currentTime;
  const back = once(video, 'seeked', 10000, signal);
  video.currentTime = 0;
  await back;
  check(signal);
  return duration;
}

type FrameCallback = (callback: () => void) => number;

async function seekFrames(video: HTMLVideoElement, targets: number[], duration: number, spot: Placement, transfer: Transfer | null, channel: Channel, signal: AbortSignal | undefined): Promise<void> {
  const pixels = await pixelsModule();
  const shown = (video as unknown as { requestVideoFrameCallback?: FrameCallback }).requestVideoFrameCallback?.bind(video);
  for (const t of targets) {
    check(signal);
    // 1 ms late: WebM keeps times in milliseconds, so a frame due at 66.7 ms is stored at 67.
    const at = Math.min(t + 1e-3, Math.max(0, duration - 1e-3));
    const painted = shown ? new Promise<void>((r) => shown(() => r())) : null;
    const seeked = once(video, 'seeked', 10000, signal);
    video.currentTime = at;
    let came = (await seeked) || !video.seeking;
    check(signal);
    if (!came) {
      // Safari 27 now and then drops a seek without an event: once more, a hair later.
      const again = once(video, 'seeked', 10000, signal);
      video.currentTime = at + 1e-3;
      came = (await again) || !video.seeking;
      check(signal);
    }
    if (!came) throw new ImageRecodeError('decode-failed', `This video did not seek to ${round(at)} s within 20 s: it may be damaged.`);
    // The new frame is on screen when the callback comes; some browsers send none for a paused video.
    if (painted) await Promise.race([painted, new Promise((r) => setTimeout(r, 100))]);
    check(signal);
    // HDR: as a VideoFrame, so that the worker can undo the browser's curve.
    if (transfer && typeof VideoFrame !== 'undefined') {
      let frame: VideoFrame | null;
      try {
        frame = new VideoFrame(video, { timestamp: Math.round(t * 1e6) });
      } catch {
        frame = null;
      }
      if (frame) {
        await channel.frame(frame, 1);
        continue;
      }
    }
    await channel.pixels(pixels.drawnPicture(video, video.videoWidth, video.videoHeight, spot), 1);
  }
}
