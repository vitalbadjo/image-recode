// The AV1 encoder in WebAssembly (src/avif/c, built by scripts/build-avif.mjs)
// and the AVIF file around its picture. Stage 1: every block 8x8, DC
// prediction, a plain quantiser.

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
  alloc(size: number): number;
  reset(): void;
  encode(rgba: number, width: number, height: number, qindex: number): number;
  output(): number;
  level(): number;
  plane(index: number): number;
  planeStride(index: number): number;
}

let module: Promise<WebAssembly.Module> | undefined;

/** A fresh instance: memory only grows, so each picture may get its own. */
export async function instantiate(): Promise<Av1Module> {
  module ??= WebAssembly.compile(decode(WASM));
  const instance = await WebAssembly.instantiate(await module);
  return instance.exports as unknown as Av1Module;
}

function decode(base64: string): Uint8Array<ArrayBuffer> {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

// Quality to the AV1 quantizer index: at 50..90 the index that gives the
// luma SSIM of our WebP encoder at the same quality (median of 11 photos),
// straight lines between, 255 at 0 and 1 at 100.
const SCALE: [number, number][] = [[0, 255], [50, 134], [60, 125], [70, 117], [80, 100], [90, 59], [100, 1]];

/** Quality 0..100 to the AV1 quantizer index 255..1. */
export function qindexFor(quality: number): number {
  const q = Math.min(100, Math.max(0, quality));
  let i = 1;
  while (i < SCALE.length - 1 && SCALE[i]![0] < q) i++;
  const [q0, x0] = SCALE[i - 1]!;
  const [q1, x1] = SCALE[i]!;
  return Math.round(x0 + ((x1 - x0) * (q - q0)) / (q1 - q0));
}

/** Encode one picture; `qindex` overrides the quality, for measurements. */
export async function encodeAvif(image: RawImage, options: { quality: number; qindex?: number }, av1?: Av1Module): Promise<Uint8Array> {
  const { data, width, height } = image;
  const wasm = av1 ?? (await instantiate());
  wasm.reset();
  const at = wasm.alloc(data.length);
  if (!at) throw new Error('not enough memory for the picture');
  new Uint8Array(wasm.memory.buffer, at, data.length).set(data);
  const size = wasm.encode(at, width, height, options.qindex ?? qindexFor(options.quality));
  if (!size) throw new Error('the AV1 encoder failed');
  const obus = new Uint8Array(wasm.memory.buffer, wasm.output(), size);
  return packAvif({ obus, width, height, level: wasm.level() });
}
