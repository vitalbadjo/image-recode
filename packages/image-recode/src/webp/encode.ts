// WebP container (RIFF) around a lossy VP8 frame, with an optional alpha
// plane. Layout: RFC 9649, section 2.

import { encodeAlpha } from './alpha.ts';
import { encodeVp8, type Vp8Tuning } from './vp8.ts';

export interface RawImage {
  /** RGBA, 8 bits per channel, not premultiplied, rows top to bottom. */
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

const fourCc = (text: string): number[] => [...text].map((c) => c.charCodeAt(0));

/** Join chunks into a RIFF/WEBP file; each chunk is padded to an even size. */
export function riff(chunks: [string, Uint8Array][]): Uint8Array {
  let size = 12;
  for (const [, payload] of chunks) size += 8 + payload.length + (payload.length & 1);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(fourCc('RIFF'), 0);
  view.setUint32(4, size - 8, true);
  out.set(fourCc('WEBP'), 8);
  let at = 12;
  for (const [tag, payload] of chunks) {
    out.set(fourCc(tag), at);
    view.setUint32(at + 4, payload.length, true);
    out.set(payload, at + 8);
    at += 8 + payload.length + (payload.length & 1);
  }
  return out;
}

/**
 * Colour under fully transparent pixels is invisible but still costs bytes
 * and, being black, bleeds into soft edges after lossy coding. Replace it
 * with the nearest visible colour of the same row (or of the row above).
 */
export function fillTransparent(source: RawImage['data'], width: number, height: number): Uint8Array {
  const out = new Uint8Array(source);
  for (let y = 0; y < height; y++) {
    const row = y * width * 4;
    let last = -1;
    for (let x = 0; x < width; x++) {
      const i = row + x * 4;
      if (out[i + 3] !== 0) {
        if (last < 0) {
          // Leading transparent pixels take the first visible colour.
          for (let j = row; j < i; j += 4) {
            out[j] = out[i];
            out[j + 1] = out[i + 1];
            out[j + 2] = out[i + 2];
          }
        }
        last = i;
      } else if (last >= 0) {
        out[i] = out[last];
        out[i + 1] = out[last + 1];
        out[i + 2] = out[last + 2];
      }
    }
    if (last < 0 && y > 0) {
      // Nothing visible in this row: repeat the row above.
      for (let i = row; i < row + width * 4; i += 4) {
        out[i] = out[i - width * 4];
        out[i + 1] = out[i - width * 4 + 1];
        out[i + 2] = out[i - width * 4 + 2];
      }
    }
  }
  return out;
}

/**
 * Encode RGBA pixels as a lossy WebP file. Colour is lossy; transparency, if
 * the image has any, is stored exactly.
 */
export function encodeWebp(image: RawImage, options: WebpEncodeOptions = {}): Uint8Array {
  const { width, height } = image;
  const quality = options.quality ?? 75;
  let data = image.data;

  let transparent = false;
  const pixels = width * height;
  if (data.length >= pixels * 4) {
    for (let i = 3; i < pixels * 4; i += 4) {
      if (data[i] !== 255) {
        transparent = true;
        break;
      }
    }
  }
  if (!transparent) {
    return riff([['VP8 ', encodeVp8(data, width, height, quality, options.tuning)]]);
  }

  const alpha = new Uint8Array(pixels);
  for (let i = 0; i < pixels; i++) alpha[i] = data[i * 4 + 3];
  data = fillTransparent(data, width, height);
  const frame = encodeVp8(data, width, height, quality, options.tuning);

  // Extended format header: the alpha flag and the canvas size minus one.
  const header = new Uint8Array(10);
  header[0] = 0x10;
  header[4] = (width - 1) & 255;
  header[5] = ((width - 1) >> 8) & 255;
  header[6] = ((width - 1) >> 16) & 255;
  header[7] = (height - 1) & 255;
  header[8] = ((height - 1) >> 8) & 255;
  header[9] = ((height - 1) >> 16) & 255;
  return riff([
    ['VP8X', header],
    ['ALPH', encodeAlpha(alpha, width, height)],
    ['VP8 ', frame],
  ]);
}
