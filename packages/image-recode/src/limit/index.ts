// `maxBytes` in the browser: the search of search.ts on canvases.

import type { Surface } from '../native.ts';
import type { ConvertOptions, ConvertResult } from '../index.ts';
import type { ResizeOptions } from '../types.ts';
import { fitBytes } from './search.ts';

const TILE = 128;
/** 8 by 8 tiles of 128 pixels: 1 MP. */
const ACROSS = 8;

/** Tiles taken evenly over the picture, edges included, side by side on one canvas. */
export function tilesOf(surface: Surface): Surface | undefined {
  const { canvas, width, height } = surface;
  // A panorama less than 128 pixels high gets clipped tiles: they guess low, and the first full pass corrects that.
  if (width * height <= 3e6) return undefined;
  const side = TILE * ACROSS;
  // As in native.ts; importing it from there would split the core in two.
  const tiles = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(side, side) : Object.assign(document.createElement('canvas'), { width: side, height: side });
  const context = tiles.getContext('2d') as Surface['context'];
  for (let i = 0; i < ACROSS * ACROSS; i++) {
    const x = i % ACROSS;
    const y = (i - x) / ACROSS;
    const from = (length: number, at: number): number => Math.round(((length - TILE) * at) / (ACROSS - 1));
    context.drawImage(canvas, from(width, x), from(height, y), TILE, TILE, x * TILE, y * TILE, TILE, TILE);
  }
  return { canvas: tiles, context, width: side, height: side, limited: false };
}

export function limit(
  first: Surface,
  options: ConvertOptions & { maxBytes: number },
  quality: number,
  draw: (resize: ResizeOptions) => Promise<Surface>,
  encode: (surface: Surface, quality: number) => Promise<Blob>,
  finish: (surface: Surface, encoded: Blob, quality: number) => Promise<ConvertResult>,
): Promise<ConvertResult> {
  const fit = options.resize?.fit;
  return fitBytes({
    limit: options.maxBytes,
    ceiling: options.to === 'png' ? undefined : quality,
    exact: fit === 'cover' || fit === 'contain',
    first,
    draw: (width, height) => draw({ width, height }),
    encode,
    finish,
    tiles: tilesOf,
    power: options.to === 'avif' ? 1.3 : 1.5,
    signal: options.signal,
  });
}
