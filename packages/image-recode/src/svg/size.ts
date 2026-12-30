// The size of an SVG picture and the size it is drawn at. No DOM in here: the
// root element's attributes come in as text, so this runs in tests as it is.

import type { ResizeOptions } from '../types.ts';

/** CSS pixels per unit; a number alone is pixels. Percentages and units of the font give no size. */
const UNIT: Record<string, number> = { px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, pt: 96 / 72, pc: 16 };

/** A `width` or `height` of the root element in CSS pixels, or undefined when it gives no size. */
export function pixels(value: string | null | undefined): number | undefined {
  const found = /^\s*\+?(\d+\.?\d*(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?)(px|in|cm|mm|q|pt|pc)?\s*$/i.exec(value ?? '');
  const size = found ? +found[1] * (found[2] ? UNIT[found[2].toLowerCase()] : 1) : 0;
  return size > 0 && size < Infinity ? size : undefined;
}

export interface SvgSize {
  /** CSS pixels; may be a fraction. */
  width: number;
  height: number;
  /** The root has a `viewBox` that can be used. Without one, `0 0 width height` has to be written before the size is changed. */
  box: boolean;
}

/**
 * The size of the picture: `width` and `height`; else the `viewBox`, a single
 * side keeping its proportions; else 300 by 150, as browsers do.
 */
export function sizeOf(width: string | null | undefined, height: string | null | undefined, viewBox: string | null | undefined): SvgSize {
  const w = pixels(width);
  const h = pixels(height);
  // "min-x min-y width height", apart by spaces, commas or both.
  const numbers = (viewBox ?? '').trim().split(/\s*,\s*|\s+/).map((part) => (part ? +part : NaN));
  const [, , bw, bh] = numbers;
  const box = numbers.length == 4 && numbers.every(Number.isFinite) && bw > 0 && bh > 0;
  if (box && !(w && h)) return { width: w ?? (h ? (h * bw) / bh : bw), height: h ?? (w ? (w * bh) / bw : bh), box };
  return { width: w ?? 300, height: h ?? 150, box };
}

const side = (value: number): number => Math.max(1, Math.round(value));

/**
 * The pixels to draw a picture of `w` by `h` at, so that the canvas code,
 * which then places it by the same `resize`, finds nothing left to scale: a
 * vector picture is drawn at its final size, never drawn and then stretched.
 * It grows to the size asked for; only `upscale: false` keeps it at its own.
 */
export function drawnSize(w: number, h: number, resize: ResizeOptions | undefined): [number, number] {
  const { width, height, fit, upscale } = resize ?? {};
  const x = width ? width / w : Infinity;
  const y = height ? height / h : Infinity;
  // 'cover' fills the size and the canvas code cuts the rest off; the others fit inside it.
  let scale = fit === 'cover' ? Math.max(x, y) : Math.min(x, y);
  if (scale === Infinity || (scale > 1 && upscale === false)) scale = 1;
  return [side(w * scale), side(h * scale)];
}
