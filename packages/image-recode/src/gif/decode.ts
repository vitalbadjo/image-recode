// Reading GIF (GIF89a, and GIF87a which is a subset of it): the blocks, the
// LZW-coded pixels, interlaced rows, and the frames put together on a canvas
// the way browsers show them. Written from the GIF89a specification.
//
// Browsers forgive a lot, and so does this reader: a missing trailer, a
// frame whose data ends early (its other pixels stay as they were) and a
// frame that reaches beyond the canvas (it is cut). What it refuses is a file
// with no picture in it at all and a file beyond the limits below.

import { ImageRecodeError } from '../errors.ts';

/** Largest file, canvas, number of frames and number of pixels over all frames that are read. */
export const LIMITS = { file: 256 * 1024 * 1024, canvas: 1 << 24, frames: 20_000, pixels: 2 ** 31 } as const;

export interface GifFrame {
  /** Where the frame is drawn, as stored (not yet cut to the canvas). */
  x: number;
  y: number;
  width: number;
  height: number;
  interlaced: boolean;
  /** RGB triples of the colour table the frame uses: its own or the global one; null if the file has neither (then it is drawn black). */
  palette: Uint8Array | null;
  local: boolean;
  /** Index of the transparent colour, or -1. */
  transparent: number;
  /** In hundredths of a second, as stored. */
  delay: number;
  /** 0 and 1: leave the frame; 2: clear its area; 3: put back what was there before. */
  disposal: number;
  /** The image descriptor, its colour table and its data: `bytes.subarray(start, end)`. */
  start: number;
  end: number;
  /** The byte with the LZW minimum code size, followed by the data sub-blocks. */
  data: number;
}

export interface GifFile {
  bytes: Uint8Array;
  width: number;
  height: number;
  /** RGB triples of the global colour table, or null. */
  palette: Uint8Array | null;
  /** NETSCAPE2.0 loop count (0 = forever), or null when the file has none and plays once. */
  loops: number | null;
  frames: GifFrame[];
}

const damaged = (message: string): ImageRecodeError => new ImageRecodeError('decode-failed', `Not a readable GIF: ${message}.`);

/** Is this the start of a GIF? */
export const isGif = (bytes: Uint8Array): boolean =>
  bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61;

/** Read the structure of a GIF. The pixels are decoded later, one frame at a time. */
export function parseGif(bytes: Uint8Array): GifFile {
  if (bytes.length > LIMITS.file) throw new ImageRecodeError('too-large', `GIF files up to ${LIMITS.file / 1024 / 1024} MB are read.`);
  if (!isGif(bytes)) throw damaged('no GIF signature');
  if (bytes.length < 13) throw damaged('the header is cut off');
  const word = (at: number): number => bytes[at] | (bytes[at + 1] << 8);
  const width = word(6);
  const height = word(8);
  if (!width || !height) throw damaged('the canvas is empty');
  if (width * height > LIMITS.canvas) throw new ImageRecodeError('too-large', `GIF canvases up to ${LIMITS.canvas} pixels are read; this one is ${width}x${height}.`);
  const flags = bytes[10];
  let at = 13;
  let palette: Uint8Array | null = null;
  if (flags & 0x80) {
    const size = 3 << ((flags & 7) + 1);
    // A table cut off by the end of the file is read as far as it goes, the rest black.
    palette = new Uint8Array(size);
    palette.set(bytes.subarray(at, at + size));
    at += size;
  }

  let loops: number | null = null;
  const frames: GifFrame[] = [];
  let control = { transparent: -1, delay: 0, disposal: 0 };
  let pixels = 0;

  /** Skip data sub-blocks; returns the offset after the terminator, or -1 if the file ends first. */
  const skipBlocks = (from: number): number => {
    let p = from;
    while (p < bytes.length) {
      const size = bytes[p];
      if (size === 0) return p + 1;
      p += size + 1;
    }
    return -1;
  };

  while (at < bytes.length) {
    const kind = bytes[at];
    if (kind === 0x3b) break; // trailer
    if (kind === 0x21) {
      const label = bytes[at + 1];
      if (label === 0xf9 && bytes[at + 2] >= 4 && at + 7 < bytes.length) {
        const packed = bytes[at + 3];
        control = {
          transparent: packed & 1 ? bytes[at + 6] : -1,
          delay: word(at + 4),
          disposal: (packed >> 2) & 7,
        };
      } else if (label === 0xff && bytes[at + 2] === 11 && at + 18 < bytes.length) {
        const name = String.fromCharCode(...bytes.subarray(at + 3, at + 14));
        if ((name === 'NETSCAPE2.0' || name === 'ANIMEXTS1.0') && bytes[at + 14] >= 3 && bytes[at + 15] === 1) loops = word(at + 16);
      }
      const next = skipBlocks(at + 2);
      if (next < 0) break;
      at = next;
      continue;
    }
    if (kind !== 0x2c) {
      // Something that is not a block: browsers stop here.
      break;
    }
    if (at + 10 > bytes.length) break;
    const start = at;
    const x = word(at + 1);
    const y = word(at + 3);
    const w = word(at + 5);
    const h = word(at + 7);
    const packed = bytes[at + 9];
    at += 10;
    let framePalette = palette;
    const local = (packed & 0x80) !== 0;
    if (local) {
      const size = 3 << ((packed & 7) + 1);
      framePalette = new Uint8Array(size);
      framePalette.set(bytes.subarray(at, at + size));
      at += size;
    }
    const data = at;
    if (data >= bytes.length) break;
    const end = skipBlocks(data + 1);
    // A frame cut off by the end of the file is kept: what is there is drawn.
    const frameEnd = end < 0 ? bytes.length : end;
    if (w && h) {
      if (frames.length >= LIMITS.frames) throw new ImageRecodeError('too-large', `GIFs with up to ${LIMITS.frames} frames are read.`);
      pixels += Math.max(w * h, width * height);
      if (pixels > LIMITS.pixels) throw new ImageRecodeError('too-large', 'This GIF has more pixels over all its frames than are read.');
      frames.push({ x, y, width: w, height: h, interlaced: (packed & 0x40) !== 0, palette: framePalette, local, ...control, start, end: frameEnd, data });
    }
    control = { transparent: -1, delay: 0, disposal: 0 };
    if (end < 0) break;
    at = end;
  }
  if (!frames.length) throw damaged('it has no frame');
  return { bytes, width, height, palette, loops, frames };
}

/**
 * Decode the colour indices of a frame, rows top to bottom. Pixels the data
 * does not reach are MISSING and stay as they were when the frame is drawn.
 */
export function decodeIndices(file: GifFile, frame: GifFrame): Uint16Array {
  const { bytes } = file;
  const total = frame.width * frame.height;
  const out = new Uint16Array(total).fill(MISSING);
  const minSize = bytes[frame.data];
  if (minSize < 1 || minSize > 11) return out;
  const clear = 1 << minSize;
  const stop = clear + 1;

  const prefix = new Uint16Array(4096);
  const suffix = new Uint8Array(4096);
  const length = new Uint16Array(4096);
  for (let i = 0; i < clear; i++) {
    suffix[i] = i;
    length[i] = 1;
  }

  // Rows in the order they are stored.
  const rows = new Uint32Array(frame.height);
  if (frame.interlaced) {
    let r = 0;
    for (const [first, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) for (let y = first; y < frame.height; y += step) rows[r++] = y;
  } else {
    for (let y = 0; y < frame.height; y++) rows[y] = y;
  }
  let written = 0;
  const w = frame.width;
  const put = (index: number): void => {
    const row = rows[(written / w) | 0];
    out[row * w + (written % w)] = index;
    written++;
  };

  let size = minSize + 1;
  let next = stop + 1;
  let previous = -1;
  let acc = 0;
  let bits = 0;
  let p = frame.data + 1;
  let block = 0;
  const stack = new Uint8Array(4096);
  while (written < total) {
    while (bits < size) {
      if (block === 0) {
        if (p >= frame.end || p >= bytes.length) return out;
        block = bytes[p++];
        if (block === 0) return out;
      }
      if (p >= bytes.length) return out;
      acc |= bytes[p++] << bits;
      bits += 8;
      block--;
    }
    const code = acc & ((1 << size) - 1);
    acc >>>= size;
    bits -= size;
    if (code === clear) {
      size = minSize + 1;
      next = stop + 1;
      previous = -1;
      continue;
    }
    if (code === stop) return out;
    if (previous < 0) {
      if (code >= clear) return out; // a broken stream: browsers stop the frame here
      put(code);
      previous = code;
      continue;
    }
    let first: number;
    let n: number;
    if (code < next) {
      n = length[code];
      for (let c = code, i = n - 1; i >= 0; i--, c = prefix[c]) stack[i] = suffix[c];
      first = stack[0];
    } else if (code === next) {
      const m = length[previous];
      for (let c = previous, i = m - 1; i >= 0; i--, c = prefix[c]) stack[i] = suffix[c];
      first = stack[0];
      stack[m] = first;
      n = m + 1;
    } else {
      return out;
    }
    for (let i = 0; i < n && written < total; i++) put(stack[i]);
    if (next < 4096) {
      prefix[next] = previous;
      suffix[next] = first;
      length[next] = length[previous] + 1;
      next++;
      if (next === 1 << size && size < 12) size++;
    }
    previous = code;
  }
  return out;
}

/** A pixel the frame's data did not reach. */
export const MISSING = 0xffff;

/**
 * Pixels as 32-bit words that read as R, G, B, A bytes in memory on the
 * little-endian machines browsers run on. Fully transparent is always 0.
 */
export type Canvas = Uint32Array;

/**
 * RGB triples to words, one per index; the transparent index and indices past
 * the table are 0. A frame without any table is drawn black, as Chrome does.
 */
export function colours(palette: Uint8Array | null, transparent: number): Uint32Array {
  const out = new Uint32Array(256);
  if (!palette) {
    out.fill(0xff000000);
    if (transparent >= 0 && transparent < 256) out[transparent] = 0;
    return out;
  }
  for (let i = 0; i < 256 && i * 3 + 2 < palette.length; i++) {
    out[i] = (palette[i * 3] | (palette[i * 3 + 1] << 8) | (palette[i * 3 + 2] << 16) | 0xff000000) >>> 0;
  }
  if (transparent >= 0 && transparent < 256) out[transparent] = 0;
  return out;
}

/**
 * Plays the frames one after the other as a browser does: the canvas starts
 * transparent, disposal 2 clears a frame's area to transparent and disposal
 * 3 puts back what was under it.
 */
export class Player {
  readonly width: number;
  readonly height: number;
  /** The picture with the current frame drawn. */
  readonly canvas: Canvas;
  /** What was there before the current frame was drawn (after the disposal of the one before). */
  readonly before: Canvas;
  private last: GifFrame | null = null;
  private saved: Canvas | null = null;
  private readonly file: GifFile;

  constructor(file: GifFile) {
    this.file = file;
    this.width = file.width;
    this.height = file.height;
    this.canvas = new Uint32Array(file.width * file.height);
    this.before = new Uint32Array(file.width * file.height);
  }

  /** Dispose of the frame shown, then draw `frame`. */
  draw(frame: GifFrame, indices: Uint16Array = decodeIndices(this.file, frame)): void {
    const { canvas, width } = this;
    const last = this.last;
    if (last) {
      if (last.disposal === 2) {
        this.each(last, (at) => {
          canvas[at] = 0;
        });
      } else if (last.disposal === 3 && this.saved) {
        canvas.set(this.saved);
      }
    }
    this.before.set(canvas);
    if (frame.disposal === 3) {
      this.saved ??= new Uint32Array(canvas.length);
      this.saved.set(canvas);
    }
    const table = colours(frame.palette, frame.transparent);
    // The colours a table does not have are not drawn, like the transparent one.
    const known = frame.palette ? Math.min(256, (frame.palette.length / 3) | 0) : 256;
    const x0 = Math.max(0, frame.x);
    const y0 = Math.max(0, frame.y);
    const x1 = Math.min(this.width, frame.x + frame.width);
    const y1 = Math.min(this.height, frame.y + frame.height);
    for (let y = y0; y < y1; y++) {
      let from = (y - frame.y) * frame.width + (x0 - frame.x);
      for (let x = x0, at = y * width + x0; x < x1; x++, at++, from++) {
        const index = indices[from];
        if (index < known && index !== frame.transparent) canvas[at] = table[index];
      }
    }
    this.last = frame;
  }

  /** Visit the canvas offsets of a frame's area that lie on the canvas. */
  private each(frame: GifFrame, visit: (at: number) => void): void {
    const x1 = Math.min(this.width, frame.x + frame.width);
    const y1 = Math.min(this.height, frame.y + frame.height);
    for (let y = Math.max(0, frame.y); y < y1; y++) for (let x = Math.max(0, frame.x); x < x1; x++) visit(y * this.width + x);
  }
}
