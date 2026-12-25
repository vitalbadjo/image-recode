// WebP container (RIFF) around a single lossy VP8 frame.
// Layout: https://developers.google.com/speed/webp/docs/riff_container

import { encodeVp8, type Vp8Tuning } from './vp8.ts';

export interface RawImage {
  /** RGBA, 8 bits per channel, rows top to bottom. Alpha is ignored. */
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

export interface WebpEncodeOptions {
  /** 0..100, higher is better. Default 75. */
  quality?: number;
  /** Encoder internals, for benchmarks and tests. */
  tuning?: Vp8Tuning;
}

/** Encode opaque RGBA pixels as a lossy WebP file. */
export function encodeWebp(image: RawImage, options: WebpEncodeOptions = {}): Uint8Array {
  const frame = encodeVp8(
    image.data,
    image.width,
    image.height,
    options.quality ?? 75,
    options.tuning,
  );
  const padding = frame.length & 1; // chunks are padded to an even size
  const out = new Uint8Array(20 + frame.length + padding);
  const view = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  view.setUint32(4, out.length - 8, true);
  out.set([0x57, 0x45, 0x42, 0x50], 8); // "WEBP"
  out.set([0x56, 0x50, 0x38, 0x20], 12); // "VP8 "
  view.setUint32(16, frame.length, true);
  out.set(frame, 20);
  return out;
}
