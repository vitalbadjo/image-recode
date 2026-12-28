// Writing GIF from a sequence of pictures.
//
// Every frame holds only the rectangle that changed against what is already
// on the screen, and pixels inside it that stay as they are become
// transparent (or keep their colour, whichever codes shorter). Pictures equal
// to the one before are not written: the frame before stays longer. How a
// frame is cleared away (its disposal) is decided once the next picture is
// known. A frame of the source is copied as it is when the screen before it
// is the same and the copy is not longer. The colour table is the frame's
// own or the global one, whichever comes out smaller.

import type { Canvas, GifFrame } from './decode.ts';
import { encodeLzw } from './lzw.ts';

export interface Picture {
  /** What the screen shows, see `Canvas`. */
  canvas: Canvas;
  /** Hundredths of a second, as in GIF. */
  delay: number;
  /** The source frame that shows this picture, and the screen before it; null when the picture was made anew (resized). */
  source: { frame: GifFrame; before: Canvas; bytes: Uint8Array } | null;
}

export interface GifWriterOptions {
  width: number;
  height: number;
  /** RGB triples, or null. */
  palette: Uint8Array | null;
  loops: number | null;
  /** Largest colour error allowed (see `distance`); 0 writes the pictures exactly. */
  tolerance: number;
  /** One way of writing the pixels left as they are, not two (video: the second wins on text, which repeats). */
  once?: boolean;
}

/** How far apart two colours look: squared differences weighted for the eye; up to 9 * 255². */
export function distance(a: number, b: number): number {
  const r = (a & 255) - (b & 255);
  const g = ((a >>> 8) & 255) - ((b >>> 8) & 255);
  const bl = ((a >>> 16) & 255) - ((b >>> 16) & 255);
  return 3 * r * r + 4 * g * g + 2 * bl * bl;
}

/** Is the pixel inside an even area of the picture (its four neighbours have its colour)? */
export function flat(picture: Canvas, width: number, p: number): boolean {
  const v = picture[p];
  const x = p % width;
  return (x === 0 || picture[p - 1] === v) && (x === width - 1 || picture[p + 1] === v) && (p < width || picture[p - width] === v) && (p + width >= picture.length || picture[p + width] === v);
}

const word = (n: number): number[] => [n & 255, (n >> 8) & 255];

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A frame waiting for the next picture to decide its disposal. */
interface Pending {
  rect: Rect;
  /** Image descriptor, colour table and data. */
  body: Uint8Array;
  transparent: number;
  delay: number;
  /** The screen before it, and with it. */
  before: Canvas;
  shown: Canvas;
  disposal: number;
}

/** Effective time of a GIF delay in browsers: 0 and 1 are shown as 10. */
const shownFor = (delay: number): number => (delay <= 1 ? 10 : delay);

export class GifWriter {
  private readonly options: GifWriterOptions;
  private readonly parts: Uint8Array[] = [];
  private pending: Pending | null = null;
  private readonly globalIndex = new Map<number, number>();
  private readonly globalColours: Uint32Array | null = null;
  private globalClose: Uint8Array | null = null;
  private readonly size: number;
  frames = 0;

  constructor(options: GifWriterOptions) {
    this.options = options;
    this.size = options.width * options.height;
    const { palette } = options;
    let header = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, ...word(options.width), ...word(options.height)];
    if (palette) {
      const entries = palette.length / 3;
      const bits = Math.max(1, 32 - Math.clz32(entries - 1));
      header.push(0x80 | 0x70 | (bits - 1), 0, 0);
      const table = new Uint8Array(3 << bits);
      table.set(palette);
      this.parts.push(new Uint8Array(header), table);
      this.globalColours = new Uint32Array(entries);
      for (let i = 0; i < entries; i++) {
        const colour = (palette[i * 3] | (palette[i * 3 + 1] << 8) | (palette[i * 3 + 2] << 16) | 0xff000000) >>> 0;
        this.globalColours[i] = colour;
        if (!this.globalIndex.has(colour)) this.globalIndex.set(colour, i);
      }
    } else {
      header.push(0x70, 0, 0);
      this.parts.push(new Uint8Array(header));
    }
    if (options.loops !== null) {
      header = [0x21, 0xff, 11, ...[...'NETSCAPE2.0'].map((c) => c.charCodeAt(0)), 3, 1, ...word(options.loops), 0];
      this.parts.push(new Uint8Array(header));
    }
  }

  /** What the file shows after the last picture added (with losses, not always that picture); null before the first. */
  get shown(): Canvas | null {
    return this.pending?.shown ?? null;
  }

  /** Add the next picture. */
  add(picture: Picture): void {
    const { pending, size } = this;
    if (!pending) {
      const empty = new Uint32Array(size);
      this.place(picture, empty, [[0, empty]]);
      return;
    }
    // The same picture: the frame before stays longer.
    if (!this.differs(picture.canvas, pending.shown)) {
      const longer = shownFor(pending.delay) + shownFor(picture.delay);
      if (longer <= 0xffff) {
        pending.delay = longer;
        return;
      }
    }
    // What the screen can be before this picture, by the disposal of the frame before.
    const kept = pending.shown;
    let cleared: Canvas | null = null;
    const canShow = (screen: Canvas): boolean => {
      const target = picture.canvas;
      // A frame cannot make a pixel transparent; only a disposal can.
      for (let p = 0; p < size; p++) if (target[p] === 0 && screen[p] !== 0) return false;
      return true;
    };
    const clearedScreen = (): Canvas => {
      if (cleared) return cleared;
      cleared = new Uint32Array(kept);
      const { x, y, width, height } = pending.rect;
      for (let row = y; row < y + height; row++) cleared.fill(0, row * this.options.width + x, row * this.options.width + x + width);
      return cleared;
    };
    const choices: [number, Canvas][] = [[1, kept]];
    if (!canShow(kept)) {
      choices.length = 0;
      if (canShow(clearedScreen())) choices.push([2, clearedScreen()]);
      else if (canShow(pending.before)) choices.push([3, pending.before]);
    }
    if (!choices.length) {
      // Nothing gets the transparent pixels back: the frame before is written
      // again over the whole canvas and cleared away whole.
      const full = { x: 0, y: 0, width: this.options.width, height: this.options.height };
      const again = this.frameFor(pending.shown, pending.before, full)!;
      pending.rect = full;
      pending.body = again.body;
      pending.transparent = again.transparent;
      pending.shown = again.shown;
      pending.disposal = 2;
      this.flush();
      const empty = new Uint32Array(size);
      this.place(picture, empty, [[0, empty]]);
      return;
    }
    const [disposal, screen] = choices[0];
    pending.disposal = disposal;
    this.place(picture, screen, picture.source ? [[1, kept], [2, clearedScreen()], [3, pending.before]] : []);
  }

  /**
   * Make the frame for `picture` over `screen` and flush the frame before.
   * @param screens the screens the disposal of the frame before can leave, for a copy of the source frame
   */
  private place(picture: Picture, screen: Canvas, screens: [number, Canvas][]): void {
    const own = this.frameFor(picture.canvas, screen, null);
    let chosen: Pending;
    const source = picture.source;
    // Copying the source frame is possible when the screen before it is the same.
    const copy = source ? screens.find(([, s]) => equal(s, source.before)) : undefined;
    if (source && copy && (!own || own.inexact || own.body.length >= source.frame.end - source.frame.start)) {
      if (this.pending) this.pending.disposal = copy[0];
      const before = copy[1];
      const f = source.frame;
      const x = Math.max(0, f.x);
      const y = Math.max(0, f.y);
      const rect = { x, y, width: Math.max(0, Math.min(this.options.width, f.x + f.width) - x), height: Math.max(0, Math.min(this.options.height, f.y + f.height) - y) };
      chosen = {
        rect,
        body: source.bytes.subarray(f.start, f.end),
        transparent: f.transparent,
        delay: picture.delay,
        before: new Uint32Array(before),
        shown: new Uint32Array(picture.canvas),
        disposal: 1,
      };
    } else if (own) {
      chosen = { ...own, delay: picture.delay, before: new Uint32Array(screen), disposal: 1 };
    } else {
      // Nothing changed against this screen (only possible right after a disposal): a frame of one transparent pixel.
      const tiny = this.frameFor(picture.canvas, screen, { x: 0, y: 0, width: 1, height: 1 })!;
      chosen = { ...tiny, delay: picture.delay, before: new Uint32Array(screen), disposal: 1 };
    }
    this.flush();
    this.pending = chosen;
  }

  /** Write out the frame that waits, with its disposal and time. */
  private flush(): void {
    const p = this.pending;
    if (!p) return;
    const t = p.transparent;
    this.parts.push(new Uint8Array([0x21, 0xf9, 4, (p.disposal << 2) | (t >= 0 ? 1 : 0), ...word(p.delay), t >= 0 ? t : 0, 0]), p.body);
    this.frames++;
    this.pending = null;
  }

  /** The whole file. */
  finish(): Uint8Array {
    this.flush();
    this.parts.push(new Uint8Array([0x3b]));
    let length = 0;
    for (const part of this.parts) length += part.length;
    const out = new Uint8Array(length);
    let at = 0;
    for (const part of this.parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  }

  /** Is the picture different from the screen, beyond what the tolerance lets pass? */
  private differs(target: Canvas, screen: Canvas): boolean {
    const { tolerance } = this.options;
    for (let p = 0; p < target.length; p++) {
      if (target[p] !== screen[p] && (!tolerance || target[p] === 0 || screen[p] === 0 || flat(target, this.options.width, p) || distance(target[p], screen[p]) > tolerance)) return true;
    }
    return false;
  }

  /**
   * The frame that turns `screen` into `target`, over `rect` or the smallest
   * rectangle of changes. Null when nothing changes.
   */
  private frameFor(target: Canvas, screen: Canvas, rect: Rect | null): { rect: Rect; body: Uint8Array; transparent: number; shown: Canvas; inexact: boolean } | null {
    const { width, height, tolerance } = this.options;
    const lossy = tolerance > 0;
    // Which pixels must change, and the rectangle around them.
    const size = this.size;
    const must = new Uint8Array(size);
    const free = lossy ? new Uint8Array(size) : null;
    let x0 = width;
    let y0 = height;
    let x1 = -1;
    let y1 = -1;
    for (let p = 0; p < size; p++) {
      const t = target[p];
      const s = screen[p];
      const even = lossy && t !== 0 && !flat(target, this.options.width, p);
      if (free && even) free[p] = 1;
      if (t === s) continue;
      if (even && s !== 0 && distance(t, s) <= tolerance) continue;
      must[p] = 1;
      const x = p % width;
      const y = (p - x) / width;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    if (!rect) {
      if (x1 < 0) return null;
      rect = { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
    }
    const count = rect.width * rect.height;

    // The colours the changed pixels need, and whether any pixel is left as it is.
    const used = new Map<number, number>();
    let unchanged = false;
    for (let row = 0; row < rect.height; row++) {
      for (let col = 0, p = (rect.y + row) * width + rect.x; col < rect.width; col++, p++) {
        if (must[p]) used.set(target[p], (used.get(target[p]) ?? 0) + 1);
        else unchanged = true;
      }
    }

    const attempts: { colours: Uint32Array; entries: number; transparent: number; index: Map<number, number>; close: Uint8Array | null; table: boolean }[] = [];
    // Its own table: the colours used, and a transparent entry if needed.
    if (used.size + (unchanged ? 1 : 0) <= 256) {
      const list = [...used.keys()];
      const entries = list.length + (unchanged ? 1 : 0);
      const colours = new Uint32Array(Math.max(2, entries));
      const index = new Map<number, number>();
      list.forEach((c, i) => {
        colours[i] = c;
        index.set(c, i);
      });
      attempts.push({ colours, entries, transparent: unchanged ? list.length : -1, index, close: lossy ? closeTable(colours, entries, tolerance) : null, table: true });
    }
    // The global table, if it has every colour and an entry to spare for transparency.
    if (this.globalColours) {
      let all = true;
      for (const c of used.keys()) if (!this.globalIndex.has(c)) all = false;
      let transparent = -1;
      if (all && unchanged) {
        const taken = new Set<number>();
        for (const c of used.keys()) taken.add(this.globalIndex.get(c)!);
        for (let i = 0; i < 256; i++) {
          if (!taken.has(i)) {
            transparent = i;
            break;
          }
        }
      }
      if (all && (!unchanged || transparent >= 0)) {
        const entries = Math.max(this.globalColours.length, transparent + 1);
        const colours = new Uint32Array(entries);
        colours.set(this.globalColours);
        const index = new Map(this.globalIndex);
        // The colour of the entry taken for transparency is no longer found there (a table may hold a colour twice).
        if (transparent >= 0 && transparent < this.globalColours.length && index.get(this.globalColours[transparent]) === transparent) index.delete(this.globalColours[transparent]);
        if (lossy && !this.globalClose) this.globalClose = closeTable(colours, 256, tolerance);
        attempts.push({ colours, entries, transparent, index, close: this.globalClose, table: false });
      }
    }
    if (!attempts.length) {
      // No entry to spare for transparency: every pixel of the rectangle gets its colour.
      const all = new Map<number, number>();
      let clearNeeded = false;
      for (let row = 0; row < rect.height && all.size <= 256; row++) {
        for (let col = 0, p = (rect.y + row) * width + rect.x; col < rect.width; col++, p++) {
          if (target[p] === 0) clearNeeded = true;
          else if (!all.has(target[p])) all.set(target[p], all.size);
        }
      }
      if (all.size <= 256 && !clearNeeded) {
        const colours = new Uint32Array(Math.max(2, all.size));
        for (const [c, i] of all) colours[i] = c;
        attempts.push({ colours, entries: all.size, transparent: -1, index: all, close: lossy ? closeTable(colours, all.size, tolerance) : null, table: true });
      }
    }
    let inexact = false;
    if (!attempts.length) {
      inexact = true;
      // More than 255 colours change in one go (a disposal brought back an older picture):
      // the least used of them are replaced by the nearest of the rest.
      const list = [...used.entries()].sort((a, b) => b[1] - a[1]).slice(0, 255).map(([c]) => c);
      const colours = new Uint32Array(256);
      const index = new Map<number, number>();
      list.forEach((c, i) => {
        colours[i] = c;
        index.set(c, i);
      });
      for (const c of used.keys()) {
        if (index.has(c)) continue;
        let best = 0;
        for (let i = 1; i < list.length; i++) if (distance(c, colours[i]) < distance(c, colours[best])) best = i;
        index.set(c, best);
      }
      attempts.push({ colours, entries: 256, transparent: 255, index, close: lossy ? closeTable(colours, 256, tolerance) : null, table: true });
    }

    let best: { rect: Rect; body: Uint8Array; transparent: number; shown: Canvas; inexact: boolean } | null = null;
    const key = new Int16Array(count);
    const clear = new Uint8Array(count);
    const freeHere = free ? new Uint8Array(count) : null;
    const chosen = new Uint8Array(count);
    // Two ways with every table: a pixel left as it is may take either index (the
    // encoder picks), or the colour wherever the table has it. Neither always wins:
    // the second keeps the strings of the picture itself, which repeat in text.
    const tries: [(typeof attempts)[number], boolean][] = [];
    for (const attempt of attempts) {
      tries.push([attempt, false]);
      if (unchanged && attempt.transparent >= 0 && !this.options.once) tries.push([attempt, true]);
    }
    for (const [attempt, colourFirst] of tries) {
      const { index, transparent } = attempt;
      let lastColour = -1;
      let lastKey = -1;
      for (let row = 0, i = 0; row < rect.height; row++) {
        for (let col = 0, p = (rect.y + row) * width + rect.x; col < rect.width; col++, p++, i++) {
          const t = target[p];
          if (t !== lastColour) {
            lastColour = t;
            lastKey = t === 0 ? -1 : (index.get(t) ?? -1);
          }
          const k = lastKey;
          key[i] = k;
          // Transparent leaves the screen as it is: right where nothing must change.
          clear[i] = transparent >= 0 && !must[p] && (k < 0 || (!colourFirst && (!inexact || t === screen[p]))) ? 1 : 0;
          if (freeHere) freeHere[i] = free![p];
        }
      }
      const bits = Math.max(1, 32 - Math.clz32(attempt.entries - 1));
      const data = encodeLzw({ count, key, clear, transparent, free: freeHere, close: attempt.close }, 1 << bits, chosen);
      const head = [0x2c, ...word(rect.x), ...word(rect.y), ...word(rect.width), ...word(rect.height), attempt.table ? 0x80 | (bits - 1) : 0];
      const tableBytes = attempt.table ? 3 << bits : 0;
      const body = new Uint8Array(head.length + tableBytes + data.length);
      body.set(head);
      if (attempt.table) {
        for (let i = 0; i < attempt.entries; i++) {
          const c = attempt.colours[i];
          body[10 + i * 3] = c & 255;
          body[11 + i * 3] = (c >>> 8) & 255;
          body[12 + i * 3] = (c >>> 16) & 255;
        }
      }
      body.set(data, head.length + tableBytes);
      if (best && best.body.length <= body.length) continue;
      const shown = new Uint32Array(screen);
      for (let row = 0, i = 0; row < rect.height; row++) {
        for (let col = 0, p = (rect.y + row) * width + rect.x; col < rect.width; col++, p++, i++) {
          if (chosen[i] !== transparent) shown[p] = attempt.colours[chosen[i]];
        }
      }
      best = { rect, body, transparent, shown, inexact };
    }
    return best;
  }
}

/** `close[a * 256 + b]`: colour b may stand in for colour a when not 0; 255 for the same colour, less the farther. */
function closeTable(colours: Uint32Array, entries: number, tolerance: number): Uint8Array {
  const close = new Uint8Array(65536);
  for (let a = 0; a < entries; a++) {
    for (let b = 0; b < entries; b++) {
      const d = distance(colours[a], colours[b]);
      if (d <= tolerance) close[(a << 8) | b] = 255 - Math.floor((254 * d) / (tolerance + 1));
    }
  }
  return close;
}

function equal(a: Canvas, b: Canvas): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
