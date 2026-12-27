// Colours for resized GIF frames. Shrinking mixes neighbouring pixels into
// colours the frame's table does not have; every pixel gets the nearest
// colour of that table again, or, with dithering, the error of that choice
// is passed on to the pixels to the right and below (Floyd and Steinberg),
// so that dots of nearby colours show the shade between them.
//
// In an animation, dots that move from frame to frame flicker and cost
// bytes. Pixels whose shrunk colour did not change keep the colour they had,
// so a still part of the picture stays still. Measured against an ordered
// (Bayer) pattern, which never flickers but barely helps: see the CHANGELOG.

import type { Canvas } from './decode.ts';

/** Whether to dither: always, never, or only where the picture is smooth (not flat, not sharp edges like text). */
export type DitherMode = boolean | 'auto';

/** Largest difference (0..255) between a pixel and its neighbours that still counts as smooth shading for 'auto'. */
const SMOOTH = 40;

export class Mapper {
  private readonly colours: number[];
  private readonly cache = new Map<number, number>();

  /** @param palette RGB triples; @param transparent its transparent index, or -1 */
  constructor(palette: Uint8Array, transparent: number) {
    const colours: number[] = [];
    const seen = new Set<number>();
    for (let i = 0; i * 3 + 2 < palette.length && i < 256; i++) {
      if (i === transparent) continue;
      const c = (palette[i * 3] | (palette[i * 3 + 1] << 8) | (palette[i * 3 + 2] << 16) | 0xff000000) >>> 0;
      if (!seen.has(c)) {
        seen.add(c);
        colours.push(c);
      }
    }
    if (!colours.length) colours.push(0xff000000);
    this.colours = colours;
  }

  /** The nearest colour of the table. */
  nearest(colour: number): number {
    const key = colour & 0xffffff;
    let found = this.cache.get(key);
    if (found === undefined) {
      let best = Infinity;
      found = this.colours[0];
      for (const c of this.colours) {
        const d = plain(colour, c);
        if (d < best) {
          best = d;
          found = c;
          if (!d) break;
        }
      }
      this.cache.set(key, found);
    }
    return found;
  }

  /**
   * Give every pixel of `shrunk` a colour of the table. Pixels equal to the
   * same place in `before` (the shrunk picture of the frame before) keep their
   * colour from `kept`.
   */
  map(shrunk: Canvas, width: number, before: Canvas | null, kept: Canvas | null, dither: DitherMode, out: Canvas): void {
    const height = shrunk.length / width;
    // Errors still to be added: this row and the next, three channels, one pixel of margin each side.
    const stride = (width + 2) * 3;
    const errors = new Float32Array(stride * 2);
    for (let y = 0, p = 0; y < height; y++) {
      const row = (y & 1) * stride;
      const below = stride - row;
      errors.fill(0, below, below + stride);
      for (let x = 0; x < width; x++, p++) {
        const c = shrunk[p];
        if (c >>> 24 < 128) {
          out[p] = 0;
          continue;
        }
        const still = before !== null && kept !== null && before[p] === c && kept[p] !== 0;
        const spread = dither === true || (dither === 'auto' && smooth(shrunk, width, p, x));
        if (!spread) {
          out[p] = still ? kept![p] : this.nearest(c);
          continue;
        }
        const e = row + (x + 1) * 3;
        const r = (c & 255) + errors[e];
        const g = ((c >>> 8) & 255) + errors[e + 1];
        const b = ((c >>> 16) & 255) + errors[e + 2];
        const chosen = still ? kept![p] : this.nearest((clamp(r) | (clamp(g) << 8) | (clamp(b) << 16) | 0xff000000) >>> 0);
        out[p] = chosen;
        // 7/16 to the right, 3/16, 5/16 and 1/16 to the row below.
        const dr = r - (chosen & 255);
        const dg = g - ((chosen >>> 8) & 255);
        const db = b - ((chosen >>> 16) & 255);
        const pass = (at: number, share: number): void => {
          errors[at] += dr * share;
          errors[at + 1] += dg * share;
          errors[at + 2] += db * share;
        };
        pass(e + 3, 7 / 16);
        pass(below + x * 3, 3 / 16);
        pass(below + (x + 1) * 3, 5 / 16);
        pass(below + (x + 2) * 3, 1 / 16);
      }
    }
  }
}

const clamp = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

/** Squared RGB distance. */
function plain(a: number, b: number): number {
  const r = (a & 255) - (b & 255);
  const g = ((a >>> 8) & 255) - ((b >>> 8) & 255);
  const bl = ((a >>> 16) & 255) - ((b >>> 16) & 255);
  return r * r + g * g + bl * bl;
}

/** Shading: the pixel differs from some neighbour, and from none by much. Flat areas and sharp edges (text) are not. */
function smooth(picture: Canvas, width: number, p: number, x: number): boolean {
  const c = picture[p];
  let any = false;
  const look = (q: number): boolean => {
    const n = picture[q];
    if (n >>> 24 < 128) return false;
    const d = Math.max(Math.abs((c & 255) - (n & 255)), Math.abs(((c >>> 8) & 255) - ((n >>> 8) & 255)), Math.abs(((c >>> 16) & 255) - ((n >>> 16) & 255)));
    if (d > SMOOTH) return false;
    if (d) any = true;
    return true;
  };
  if (x > 0 && !look(p - 1)) return false;
  if (x < width - 1 && !look(p + 1)) return false;
  if (p >= width && !look(p - width)) return false;
  if (p + width < picture.length && !look(p + width)) return false;
  return any;
}
