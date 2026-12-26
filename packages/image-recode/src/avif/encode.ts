// The AV1 encoder in WebAssembly (src/avif/c, built by scripts/build-avif.mjs)
// and the AVIF file around its picture: square blocks of 8, 16 and 32, every
// intra mode and angle, chroma from luma, DCT and ADST; sizes, modes,
// transforms and coefficients chosen for error + lambda * bits.

import { packAvif } from './container.ts';
import { WASM } from './wasm.ts';

export interface RawImage {
  /** RGBA, 8 bits per channel, rows top to bottom; alpha is not kept. */
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

/** What the module exports (see the end of encoder.c). */
export interface Av1Module {
  memory: WebAssembly.Memory;
  reset(): void;
  /** Start a picture; returns where to put its RGBA rows, STRIP at a time, or 0. */
  begin(width: number, height: number, qindex: number, lambda1000: number): number;
  feed(y0: number, count: number): void;
  /** Encode what was fed; returns the size of the OBUs, or 0. */
  finish(): number;
  output(): number;
  level(): number;
  plane(index: number): number;
  planeStride(index: number): number;
  blocks(bsl: number): number;
  /**
   * Blocks written of a kind: 0 DC, 1 directional, 2 smooth or Paeth luma; 3 chroma from luma, 4 other
   * chroma; 5 no choice of transform (32x32 or nothing to code), 6 some ADST, 7 DCT both ways.
   */
  count(kind: number): number;
}

/**
 * The weight of a bit against the squared error, as a share of the squared
 * AC step (in units of the picture). Measured on 11 photos at 0.03 to 0.2:
 * the files at equal SSIM are smallest between 0.05 and 0.1.
 */
const LAMBDA = 0.07;

/** Rows handed to the module at a time (STRIP in encoder.c). */
const STRIP = 32;

let module: Promise<WebAssembly.Module> | undefined;

/** A fresh instance: memory only grows, so each picture may get its own. */
export async function instantiate(): Promise<Av1Module> {
  module ??= inflate(WASM).then((bytes) => WebAssembly.compile(bytes));
  const instance = await WebAssembly.instantiate(await module);
  return instance.exports as unknown as Av1Module;
}

/** The module is kept deflated (zlib format) in base64: see scripts/build-avif.mjs. */
async function inflate(base64: string): Promise<ArrayBuffer> {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer();
}

// Quality to the AV1 quantizer index: at 50..90 the index that gives the
// luma SSIM of our WebP encoder at the same quality (median of 11 photos),
// straight lines between, 255 at 0 and 1 at 100.
const SCALE: [number, number][] = [[0, 255], [50, 141], [60, 132], [70, 124], [80, 107], [90, 65], [100, 1]];

/** Quality 0..100 to the AV1 quantizer index 255..1. */
export function qindexFor(quality: number): number {
  const q = Math.min(100, Math.max(0, quality));
  let i = 1;
  while (i < SCALE.length - 1 && SCALE[i]![0] < q) i++;
  const [q0, x0] = SCALE[i - 1]!;
  const [q1, x1] = SCALE[i]!;
  return Math.round(x0 + ((x1 - x0) * (q - q0)) / (q1 - q0));
}

export interface AvifOptions {
  quality: number;
  /** Overrides the quality, for measurements. */
  qindex?: number;
  /** Lambda as a share of the squared AC step, for measurements; LAMBDA when left out. */
  lambda?: number;
}

/** Encode one picture. */
export async function encodeAvif(image: RawImage, options: AvifOptions, av1?: Av1Module): Promise<Uint8Array> {
  const { data, width, height } = image;
  const wasm = av1 ?? (await instantiate());
  wasm.reset();
  const strip = wasm.begin(width, height, options.qindex ?? qindexFor(options.quality), Math.round((options.lambda ?? LAMBDA) * 1000));
  if (!strip) throw new Error('not enough memory for the picture');
  // The pixels go in a few rows at a time, so the module never holds a second copy of them.
  for (let y = 0; y < height; y += STRIP) {
    const count = Math.min(STRIP, height - y);
    new Uint8Array(wasm.memory.buffer, strip, count * width * 4).set(data.subarray(y * width * 4, (y + count) * width * 4));
    wasm.feed(y, count);
  }
  const size = wasm.finish();
  if (!size) throw new Error('the AV1 encoder failed');
  const obus = new Uint8Array(wasm.memory.buffer, wasm.output(), size);
  return packAvif({ obus, width, height, level: wasm.level() });
}
