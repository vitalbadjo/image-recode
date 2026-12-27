// The whole conversion, on bytes: read the GIF, play its frames, resize
// them if asked, and write GIF or animated WebP. Runs in the worker (or on
// the main thread when no worker can start).

import { ImageRecodeError } from '../errors.ts';
import { resample } from '../resize/lanczos.ts';
import { placeFrame as place } from './place.ts';
import type { ResizeOptions } from '../types.ts';
import { decodeIndices, parseGif, Player, type Canvas } from './decode.ts';
import { Mapper, type DitherMode } from './palette.ts';
import { GifWriter } from './write.ts';

export interface GifJob {
  to: 'gif' | 'webp';
  quality: number;
  resize?: ResizeOptions;
  dither: DitherMode;
}

/** Largest side WebP can store. */
const WEBP_MAX_SIDE = 16383;

/** The colour error GIF may leave at a quality: 0 at 100, 1000 at 80, growing with the square of the distance. */
export const tolerance = (quality: number): number => (quality >= 100 ? 0 : Math.round(1000 * ((100 - quality) / 20) ** 2));

/**
 * Convert. Returns the source itself (the same array) when it is a GIF,
 * nothing is resized and nothing written comes out smaller.
 */
export async function convertGifBytes(input: Uint8Array, job: GifJob): Promise<Uint8Array> {
  const file = parseGif(input);
  const player = new Player(file);
  const { width, height } = file;
  const spot = job.resize ? place(width, height, job.resize) : null;
  const outWidth = spot ? spot.width : width;
  const outHeight = spot ? spot.height : height;
  if (job.to === 'webp' && (outWidth > WEBP_MAX_SIDE || outHeight > WEBP_MAX_SIDE)) {
    throw new ImageRecodeError('too-large', `WebP stores at most ${WEBP_MAX_SIDE} pixels per side; this animation is ${outWidth}x${outHeight}. Set resize.`);
  }
  // Resizing to the same size changes nothing.
  const resizing = spot && !(spot.width === width && spot.height === height && spot.dw === width && spot.dh === height);

  const gif =
    job.to === 'gif'
      ? new GifWriter({ width: outWidth, height: outHeight, palette: file.palette, loops: file.loops, tolerance: tolerance(job.quality) })
      : null;
  // The WebP writer and its encoders are fetched only for WebP.
  const webp = job.to === 'webp' ? new (await import('./anim.ts')).WebpAnimWriter({ width: outWidth, height: outHeight, loops: file.loops ?? 1, quality: job.quality, tolerance: tolerance(job.quality) }) : null;

  // For resizing: the shrunk picture and its colours, of the frame before.
  let shrunkBefore: Canvas | null = null;
  let mappedBefore: Canvas | null = null;
  const mappers = new Map<Uint8Array, Mapper>();
  for (const frame of file.frames) {
    player.draw(frame, decodeIndices(file, frame));
    let picture: Canvas = player.canvas;
    if (resizing && spot) picture = shrink(player.canvas, width, height, spot);
    if (webp) {
      webp.add(picture, (frame.delay <= 1 ? 10 : frame.delay) * 10);
      continue;
    }
    if (!resizing) {
      gif!.add({ canvas: picture, delay: frame.delay, source: { frame, before: player.before, bytes: input } });
      continue;
    }
    // New colours: the nearest of the frame's own table (or a pattern of them).
    const table = frame.palette ?? new Uint8Array(6);
    let mapper = mappers.get(table);
    if (!mapper) {
      mapper = new Mapper(table, frame.transparent);
      mappers.set(table, mapper);
    }
    const mapped = new Uint32Array(picture.length);
    mapper.map(picture, outWidth, shrunkBefore, mappedBefore, job.dither, mapped);
    gif!.add({ canvas: mapped, delay: frame.delay, source: null });
    shrunkBefore = picture;
    mappedBefore = mapped;
  }
  const bytes = gif ? gif.finish() : webp!.finish();
  return gif && !resizing && bytes.length >= input.length ? input : bytes;
}

/** The picture at the size `place` worked out: Lanczos-3, the margins of 'contain' transparent. */
export function shrink(canvas: Canvas, width: number, height: number, spot: ReturnType<typeof place>): Canvas {
  // The part of the source that is used, in whole pixels.
  const sx = Math.max(0, Math.floor(spot.sx));
  const sy = Math.max(0, Math.floor(spot.sy));
  const sw = Math.min(width - sx, Math.max(1, Math.round(spot.sw)));
  const sh = Math.min(height - sy, Math.max(1, Math.round(spot.sh)));
  const part = new Uint8Array(sw * sh * 4);
  const bytes = new Uint8Array(canvas.buffer, canvas.byteOffset, canvas.byteLength);
  for (let y = 0; y < sh; y++) part.set(bytes.subarray(((sy + y) * width + sx) * 4, ((sy + y) * width + sx + sw) * 4), y * sw * 4);
  const small = resample(part, sw, sh, spot.dw, spot.dh);
  const words = new Uint32Array(small.buffer, small.byteOffset, spot.dw * spot.dh);
  const out = new Uint32Array(spot.width * spot.height);
  for (let y = 0; y < spot.dh; y++) {
    for (let x = 0; x < spot.dw; x++) {
      const v = words[y * spot.dw + x];
      // Transparent is always 0; binary alpha keeps GIF and WebP alike.
      out[(spot.dy + y) * spot.width + spot.dx + x] = v >>> 24 < 128 ? 0 : (v | 0xff000000) >>> 0;
    }
  }
  return out;
}
