// Colours of a video frame for GIF: at most 255 of them (one entry stays
// for transparency), chosen for the frame by median cut on a histogram of
// 5 bits per channel, then moved to the mean of their pixels (k-means) twice.
// The palette of the frame before stays while it still suits the new frame
// nearly as well as it suited its own: the same colours keep still parts
// still and cost no new table entries where the frame changes little.

/** 0xAABBGGRR, as `Canvas` in gif/decode.ts. */
type Pixels = Uint32Array;

const BINS = 1 << 15;
const bin = (c: number): number => ((c & 0xf8) >> 3) | ((c & 0xf800) >> 6) | ((c & 0xf80000) >> 9);

export interface Palette {
  /** 0xFFBBGGRR. */
  colours: Uint32Array;
  /** Mean error (squared, eye-weighted) on the frame it was made for. */
  error: number;
}

/** How much worse than on its own frame an old palette may do before a new one is made. */
const KEEP = 1.25;

interface Histogram {
  count: Uint32Array;
  r: Float64Array;
  g: Float64Array;
  b: Float64Array;
  used: Int32Array;
}

function histogram(pixels: Pixels): Histogram {
  const count = new Uint32Array(BINS);
  const r = new Float64Array(BINS);
  const g = new Float64Array(BINS);
  const b = new Float64Array(BINS);
  for (let i = 0; i < pixels.length; i++) {
    const c = pixels[i];
    if (c >>> 24 < 128) continue;
    const k = bin(c);
    count[k]++;
    r[k] += c & 255;
    g[k] += (c >>> 8) & 255;
    b[k] += (c >>> 16) & 255;
  }
  let n = 0;
  for (let k = 0; k < BINS; k++) if (count[k]) n++;
  const used = new Int32Array(n);
  for (let k = 0, i = 0; k < BINS; k++) {
    if (!count[k]) continue;
    used[i++] = k;
    r[k] /= count[k];
    g[k] /= count[k];
    b[k] /= count[k];
  }
  return { count, r, g, b, used };
}

const W = [3, 4, 2];

/** Mean error of the nearest colours of `colours` for the histogram, and the nearest for each bin. */
function assess(h: Histogram, colours: Uint32Array, nearest: Int32Array | null): number {
  let total = 0;
  let pixels = 0;
  const n = colours.length;
  const cr = new Float64Array(n);
  const cg = new Float64Array(n);
  const cb = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    cr[i] = colours[i] & 255;
    cg[i] = (colours[i] >>> 8) & 255;
    cb[i] = (colours[i] >>> 16) & 255;
  }
  for (let u = 0; u < h.used.length; u++) {
    const k = h.used[u];
    const r = h.r[k];
    const g = h.g[k];
    const b = h.b[k];
    let best = Infinity;
    let at = 0;
    for (let i = 0; i < n; i++) {
      const dr = r - cr[i];
      const dg = g - cg[i];
      const db = b - cb[i];
      const d = 3 * dr * dr + 4 * dg * dg + 2 * db * db;
      if (d < best) {
        best = d;
        at = i;
      }
    }
    if (nearest) nearest[u] = at;
    total += best * h.count[k];
    pixels += h.count[k];
  }
  return pixels ? total / pixels : 0;
}

/** Median cut: split the box with the most spread (weighted by its pixels) at the median of its longest side. */
function medianCut(h: Histogram, size: number): Uint32Array {
  const boxes: Int32Array[] = [h.used.slice()];
  const channel = [h.r, h.g, h.b];
  const score = (box: Int32Array): [number, number] => {
    let best = -1;
    let side = 0;
    let pixels = 0;
    for (const k of box) pixels += h.count[k];
    for (let c = 0; c < 3; c++) {
      let lo = 255;
      let hi = 0;
      for (const k of box) {
        const v = channel[c][k];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      const spread = (hi - lo) * W[c];
      if (spread > best) {
        best = spread;
        side = c;
      }
    }
    return [box.length > 1 ? best * Math.sqrt(pixels) : -1, side];
  };
  const scores = boxes.map(score);
  while (boxes.length < size) {
    let pick = -1;
    let top = 0;
    for (let i = 0; i < boxes.length; i++) {
      if (scores[i][0] > top) {
        top = scores[i][0];
        pick = i;
      }
    }
    if (pick < 0) break;
    const box = boxes[pick];
    const values = channel[scores[pick][1]];
    const sorted = Array.from(box).sort((a, b) => values[a] - values[b]);
    let half = 0;
    for (const k of sorted) half += h.count[k];
    half /= 2;
    let cut = 0;
    for (let seen = 0; cut < sorted.length - 1; cut++) {
      seen += h.count[sorted[cut]];
      if (seen >= half) break;
    }
    const a = Int32Array.from(sorted.slice(0, cut + 1));
    const b = Int32Array.from(sorted.slice(cut + 1));
    boxes[pick] = a;
    scores[pick] = score(a);
    boxes.push(b);
    scores.push(score(b));
  }
  const colours = new Uint32Array(boxes.length);
  boxes.forEach((box, i) => {
    let n = 0;
    let r = 0;
    let g = 0;
    let b = 0;
    for (const k of box) {
      const c = h.count[k];
      n += c;
      r += h.r[k] * c;
      g += h.g[k] * c;
      b += h.b[k] * c;
    }
    colours[i] = pack(r / n, g / n, b / n);
  });
  return colours;
}

const pack = (r: number, g: number, b: number): number => (Math.round(r) | (Math.round(g) << 8) | (Math.round(b) << 16) | 0xff000000) >>> 0;

/** Move each colour to the mean of the bins nearest to it. */
function refine(h: Histogram, colours: Uint32Array, nearest: Int32Array): void {
  const n = colours.length;
  const sum = new Float64Array(n * 4);
  for (let u = 0; u < h.used.length; u++) {
    const k = h.used[u];
    const i = nearest[u] * 4;
    const c = h.count[k];
    sum[i] += c;
    sum[i + 1] += h.r[k] * c;
    sum[i + 2] += h.g[k] * c;
    sum[i + 3] += h.b[k] * c;
  }
  for (let i = 0; i < n; i++) if (sum[i * 4]) colours[i] = pack(sum[i * 4 + 1] / sum[i * 4], sum[i * 4 + 2] / sum[i * 4], sum[i * 4 + 3] / sum[i * 4]);
}

/** The palette for `pixels`: `old` if it still suits, else a new one of up to `size` colours. */
export function choosePalette(pixels: Pixels, old: Palette | null, size = 255): Palette {
  const h = histogram(pixels);
  if (old) {
    const error = assess(h, old.colours, null);
    if (error <= old.error * KEEP + 2) return old;
  }
  if (h.used.length <= size) {
    const colours = new Uint32Array(h.used.length);
    for (let u = 0; u < h.used.length; u++) colours[u] = pack(h.r[h.used[u]], h.g[h.used[u]], h.b[h.used[u]]);
    return { colours, error: 0 };
  }
  const colours = medianCut(h, size);
  const nearest = new Int32Array(h.used.length);
  for (let pass = 0; pass < 2; pass++) {
    assess(h, colours, nearest);
    refine(h, colours, nearest);
  }
  return { colours, error: assess(h, colours, null) };
}

/** Largest difference (0..255) between a pixel and its neighbours that still counts as smooth shading. */
const SMOOTH = 40;

/** Largest channel difference of two pixels. */
function apart(c: number, n: number): number {
  const r = Math.abs((c & 255) - (n & 255));
  const g = Math.abs(((c >>> 8) & 255) - ((n >>> 8) & 255));
  const b = Math.abs(((c >>> 16) & 255) - ((n >>> 16) & 255));
  return r > g ? (r > b ? r : b) : g > b ? g : b;
}

/** Shading: the pixel differs from some neighbour, and from none by much. Flat areas and sharp edges (text) are not. */
function smooth(picture: Pixels, width: number, p: number, x: number): boolean {
  const c = picture[p];
  let most = 0;
  let d: number;
  if (x > 0) {
    if ((d = apart(c, picture[p - 1])) > SMOOTH) return false;
    most = d;
  }
  if (x < width - 1) {
    if ((d = apart(c, picture[p + 1])) > SMOOTH) return false;
    if (d > most) most = d;
  }
  if (p >= width) {
    if ((d = apart(c, picture[p - width])) > SMOOTH) return false;
    if (d > most) most = d;
  }
  if (p + width < picture.length) {
    if ((d = apart(c, picture[p + width])) > SMOOTH) return false;
    if (d > most) most = d;
  }
  return most > 0;
}

/** Finds the nearest colour of a palette, by a table over 6 bits per channel filled as colours come. */
export class Nearest {
  readonly colours: Uint32Array;
  private readonly table = new Int16Array(1 << 18).fill(-1);
  private readonly cr: Int32Array;
  private readonly cg: Int32Array;
  private readonly cb: Int32Array;

  constructor(colours: Uint32Array) {
    this.colours = colours;
    const n = colours.length;
    this.cr = new Int32Array(n);
    this.cg = new Int32Array(n);
    this.cb = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      this.cr[i] = colours[i] & 255;
      this.cg[i] = (colours[i] >>> 8) & 255;
      this.cb[i] = (colours[i] >>> 16) & 255;
    }
  }

  /** Index of the nearest colour to r, g, b (0..255 each). */
  find(r: number, g: number, b: number): number {
    const key = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
    let at = this.table[key];
    if (at >= 0) return at;
    // The middle of the cell.
    const R = (r & ~3) + 2;
    const G = (g & ~3) + 2;
    const B = (b & ~3) + 2;
    let best = Infinity;
    at = 0;
    const { cr, cg, cb } = this;
    for (let i = 0; i < cr.length; i++) {
      const dr = R - cr[i];
      const dg = G - cg[i];
      const db = B - cb[i];
      const d = 3 * dr * dr + 4 * dg * dg + 2 * db * db;
      if (d < best) {
        best = d;
        at = i;
      }
    }
    this.table[key] = at;
    return at;
  }
}

const clamp = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : (v + 0.5) | 0);

/**
 * Colours of the palette for `picture`, into `out`. Where `keep[p]` is set,
 * the pixel keeps `screen[p]` (what is shown already). With `dither` true, or
 * 'auto' on smooth shading, the error of each choice goes on to the pixels
 * right and below (Floyd and Steinberg), so that skies and walls show no
 * steps.
 */
export function mapPixels(picture: Pixels, width: number, nearest: Nearest, keep: Uint8Array, screen: Pixels, dither: boolean | 'auto', out: Pixels): void {
  const height = picture.length / width;
  const stride = (width + 2) * 3;
  const errors = new Float32Array(stride * 2);
  const { colours } = nearest;
  for (let y = 0, p = 0; y < height; y++) {
    const row = (y & 1) * stride;
    const below = stride - row;
    errors.fill(0, below, below + stride);
    for (let x = 0; x < width; x++, p++) {
      const c = picture[p];
      if (c >>> 24 < 128) {
        out[p] = 0;
        continue;
      }
      // What is shown already stays, and passes on no error: nothing there is chosen anew.
      if (keep[p] && screen[p] !== 0) {
        out[p] = screen[p];
        continue;
      }
      const spread = dither === true || (dither === 'auto' && smooth(picture, width, p, x));
      const e = row + (x + 1) * 3;
      let r = c & 255;
      let g = (c >>> 8) & 255;
      let b = (c >>> 16) & 255;
      if (spread) {
        r += errors[e];
        g += errors[e + 1];
        b += errors[e + 2];
      }
      const chosen = colours[nearest.find(clamp(r), clamp(g), clamp(b))];
      out[p] = chosen;
      if (!spread) continue;
      const dr = r - (chosen & 255);
      const dg = g - ((chosen >>> 8) & 255);
      const db = b - ((chosen >>> 16) & 255);
      errors[e + 3] += dr * 0.4375;
      errors[e + 4] += dg * 0.4375;
      errors[e + 5] += db * 0.4375;
      const d = below + x * 3;
      errors[d] += dr * 0.1875;
      errors[d + 1] += dg * 0.1875;
      errors[d + 2] += db * 0.1875;
      errors[d + 3] += dr * 0.3125;
      errors[d + 4] += dg * 0.3125;
      errors[d + 5] += db * 0.3125;
      errors[d + 6] += dr * 0.0625;
      errors[d + 7] += dg * 0.0625;
      errors[d + 8] += db * 0.0625;
    }
  }
}
