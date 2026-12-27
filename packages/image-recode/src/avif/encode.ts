// The AV1 encoder in WebAssembly (src/avif/c, built by scripts/build-avif.mjs)
// and the AVIF file around its pictures: square blocks of 8, 16 and 32, every
// intra mode and angle, chroma from luma, DCT and ADST; sizes, modes,
// transforms and coefficients chosen for error + lambda * bits. The picture
// is cut into bands (rows of AV1 tiles) that are coded apart, so workers can
// share them; their bytes do not depend on who coded them.

import { packAvif, type AvifParts } from './container.ts';
import { type AvifOptions, type BandJob, type Picture, bandsOf, opaque, pictureFor, settings } from './layout.ts';
import { WASM } from './wasm.ts';

export { assemble, bandsOf, drawn, meanLog, opaque, pictureFor, qindexFor, settings, toolsFor, type AvifOptions, type BandJob, type Picture } from './layout.ts';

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
  /**
   * Start a picture, or one band of it (-1: the whole); grey 1 for its alpha.
   * Returns where to put its RGBA rows, STRIP at a time, or 0.
   */
  begin(width: number, height: number, qindex: number, lambda1000: number, band: number, grey: number, tools: number, meanLog: number): number;
  feed(y0: number, count: number): void;
  /** Encode what was fed; returns the size of the OBUs, or for a band of its tiles; 0 on failure. */
  finish(): number;
  /** Write the sequence header OBU and the frame header that come before the tiles; returns their size. */
  head(): number;
  output(): number;
  /** seq_level_idx of the picture. */
  level(): number;
  bands(): number;
  bandStart(index: number): number;
  plane(index: number): number;
  planeStride(index: number): number;
  blocks(bsl: number): number;
  /**
   * Blocks written of a kind: 0 DC, 1 directional, 2 smooth or Paeth luma; 3 chroma from luma, 4 other
   * chroma; 5 no choice of transform (32x32 or nothing to code), 6 some ADST, 7 DCT both ways; with the
   * screen tools 8 a palette, 9 a copy of an earlier block, 10 the identity transform with coefficients.
   */
  count(kind: number): number;
}

/** Rows handed to the module at a time (STRIP in encoder.c). */
const STRIP = 32;

/** 'wasm': WebAssembly with SIMD. 'js': the same code without SIMD, turned into JavaScript (plain.ts). */
export type Engine = 'wasm' | 'js';

let module: Promise<WebAssembly.Module> | undefined;

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The JavaScript version, fetched only when it is needed. */
async function plain(): Promise<Av1Module> {
  return (await import('./plain.ts')).create() as unknown as Av1Module;
}

/**
 * A fresh instance: memory only grows, so each picture may get its own.
 * WebAssembly where the browser runs it with SIMD and the page allows it;
 * otherwise the JavaScript version, which writes the same bytes, slower.
 * `engine` asks for one of the two.
 */
export async function instantiate(engine?: Engine): Promise<Av1Module> {
  if (engine === 'js') return plain();
  try {
    module ??= inflate(WASM).then((bytes) => WebAssembly.compile(bytes));
    const instance = await WebAssembly.instantiate(await module);
    return instance.exports as unknown as Av1Module;
  } catch (error) {
    if (engine === 'wasm') throw error;
    try {
      return await plain();
    } catch (cause) {
      throw new Error(`${reason(error)}; the JavaScript version did not load either: ${reason(cause)}`, { cause });
    }
  }
}

/** The module is kept deflated (zlib format) in base64: see scripts/build-avif.mjs. */
async function inflate(base64: string): Promise<ArrayBuffer> {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer();
}

/** Feed rows y0.. of the picture, given as `data` from row y0 on, and encode them. */
function run(wasm: Av1Module, data: Uint8Array | Uint8ClampedArray, width: number, y0: number, y1: number): Uint8Array {
  // The pixels go in a few rows at a time, so the module never holds a second copy of them.
  const strip = stripOf.get(wasm)!;
  for (let y = y0; y < y1; y += STRIP) {
    const count = Math.min(STRIP, y1 - y);
    new Uint8Array(wasm.memory.buffer, strip, count * width * 4).set(data.subarray((y - y0) * width * 4, (y - y0 + count) * width * 4));
    wasm.feed(y, count);
  }
  const size = wasm.finish();
  if (!size) throw new Error('the AV1 encoder failed: not enough memory, or a picture it cannot code');
  return new Uint8Array(wasm.memory.buffer, wasm.output(), size).slice();
}
const stripOf = new WeakMap<Av1Module, number>();

function start(wasm: Av1Module, job: BandJob | (Omit<BandJob, 'band'> & { band: -1 })): void {
  wasm.reset();
  const strip = wasm.begin(job.width, job.height, job.qindex, job.lambda1000, job.band, job.grey ? 1 : 0, job.tools, job.mean);
  if (!strip) throw new Error('not enough memory for the picture');
  stripOf.set(wasm, strip);
}

/**
 * Encode one band, given its rows of RGBA pixels.
 * @returns its tiles, and for band 0 also the headers that come before all tiles
 */
export function encodeBand(wasm: Av1Module, job: BandJob, rows: Uint8Array | Uint8ClampedArray): { tiles: Uint8Array; head?: Uint8Array } {
  const starts = bandsOf(job.width, job.height);
  start(wasm, job);
  const tiles = run(wasm, rows, job.width, starts[job.band]!, starts[job.band + 1]!);
  if (job.band) return { tiles };
  const size = wasm.head();
  return { tiles, head: new Uint8Array(wasm.memory.buffer, wasm.output(), size).slice() };
}

/** The whole picture, or its alpha, in one go on one module. */
export function encodePicture(wasm: Av1Module, image: RawImage, options: AvifOptions, grey: boolean, picture?: Picture): Uint8Array {
  const { width, height } = image;
  const { tools, mean } = picture ?? pictureFor(image.data, width, height, options);
  start(wasm, { width, height, ...settings(options, grey), band: -1, grey, tools, mean });
  return run(wasm, image.data, width, 0, height);
}

/**
 * Encode an image on this thread, with one module: the colours, and the
 * alpha unless every pixel is opaque. The same bytes as the workers give.
 */
export async function encodeAvif(image: RawImage, options: AvifOptions, av1?: Av1Module): Promise<Uint8Array> {
  const wasm = av1 ?? (await instantiate());
  const parts: AvifParts = { width: image.width, height: image.height, color: { obus: new Uint8Array(0) } };
  const picture = pictureFor(image.data, image.width, image.height, options);
  if (!opaque(image.data)) parts.alpha = { obus: encodePicture(wasm, image, options, true, picture) };
  // The colours last, so that the module keeps their reconstruction for tests.
  parts.color.obus = encodePicture(wasm, image, options, false, picture);
  return packAvif(parts);
}
