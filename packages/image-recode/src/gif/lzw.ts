// LZW for GIF (GIF89a, appendix F) with a choice at every pixel.
//
// A pixel may be written with more than one index and look the same: one
// that the frame leaves unchanged can be the transparent index or the index
// of the colour already there. With losses allowed, a colour close enough
// to the right one will do as well. The encoder then looks, among the
// strings the dictionary has, for the longest one that fits the pixels
// ahead, and every code covers more of them.

export interface Pixels {
  /** Number of pixels, rows top to bottom. */
  count: number;
  /** The index that shows the pixel exactly, or -1 if only the transparent one does. */
  key: Int16Array;
  /** 1 where the transparent index shows the pixel well enough (it leaves what is there). */
  clear: Uint8Array;
  /** The transparent index of the frame, or -1. */
  transparent: number;
  /** For losses: 1 where the pixel may take a close colour; null for none anywhere. */
  free: Uint8Array | null;
  /** `close[a * 256 + b]` is not 0 when colour b may stand in for colour a; higher is nearer. */
  close: Uint8Array | null;
}

/** Pixels between two looks at how well a full dictionary still codes. */
const WINDOW = 1024;
/** How much worse than while it filled a full dictionary may code before it is cleared. */
const SLACK = 1;

/** Close colours tried as the start of a string, besides the exact one. */
const ROOTS = 6;

/** Node visits the search may spend on one code beyond the plain greedy match. */
const BUDGET = 48;

// Children of a dictionary entry: by index for a direct look-up, stamped so
// that a clear costs nothing, and as a list for the search among close
// colours. Made once (4 MB) and kept.
function newTables() {
  return {
    child: new Uint16Array(4096 * 256),
    stamp: new Uint16Array(4096 * 256),
    firstChild: new Int16Array(4096),
    sibling: new Int16Array(4096),
    suffix: new Uint8Array(4096),
    prefix: new Int16Array(4096),
    depth: new Uint16Array(4096),
  };
}
let tables: ReturnType<typeof newTables> | undefined;
let generation = 0;

/** Bit writer for GIF: least significant bit first, in sub-blocks of up to 255 bytes. */
class Writer {
  bytes: Uint8Array;
  length = 0;
  private acc = 0;
  private bits = 0;

  constructor(capacity: number) {
    this.bytes = new Uint8Array(Math.max(256, capacity));
  }

  put(code: number, size: number): void {
    this.acc |= code << this.bits;
    this.bits += size;
    while (this.bits >= 8) {
      this.byte(this.acc & 255);
      this.acc >>>= 8;
      this.bits -= 8;
    }
  }

  byte(value: number): void {
    if (this.length === this.bytes.length) {
      const grown = new Uint8Array(this.bytes.length * 2);
      grown.set(this.bytes);
      this.bytes = grown;
    }
    this.bytes[this.length++] = value;
  }

  flush(): void {
    if (this.bits > 0) this.byte(this.acc & 255);
    this.acc = 0;
    this.bits = 0;
  }
}

/**
 * Encode the pixels; the index chosen for every pixel is written to `chosen`.
 * Returns the LZW minimum code size byte followed by the data sub-blocks and
 * the block terminator, as they follow an image descriptor.
 */
export function encodeLzw(pixels: Pixels, colours: number, chosen: Uint8Array): Uint8Array {
  const { count, key, clear: clearOk, transparent, free, close } = pixels;
  const minSize = Math.max(2, 32 - Math.clz32(Math.max(1, colours - 1)));
  const clearCode = 1 << minSize;
  const stop = clearCode + 1;

  const { child, stamp, firstChild, sibling, suffix, prefix, depth } = (tables ??= newTables());
  let next = 0;
  let size = 0;
  const reset = (): void => {
    if (++generation === 65536) {
      stamp.fill(0);
      generation = 1;
    }
    for (let i = 0; i < clearCode; i++) {
      firstChild[i] = -1;
      suffix[i] = i;
      prefix[i] = -1;
      depth[i] = 1;
    }
    next = stop + 1;
    size = minSize + 1;
  };
  const find = (node: number, index: number): number => {
    const slot = (node << 8) | index;
    return stamp[slot] === generation ? child[slot] : -1;
  };

  const lossy = free !== null && close !== null;
  // For every colour, the others close to it, nearest first: near[k] .. near[k + 1] in nearList.
  const near = lossy ? new Uint32Array(colours + 1) : null;
  const nearList: number[] | null = lossy ? [] : null;
  if (lossy) {
    for (let k = 0; k < colours; k++) {
      near![k] = nearList!.length;
      const found: number[] = [];
      for (let c = 0; c < colours; c++) if (c !== k && close![(k << 8) | c]) found.push(c);
      found.sort((a, b) => close![(k << 8) | b] - close![(k << 8) | a]);
      nearList!.push(...found);
    }
    near![colours] = nearList!.length;
  }
  const fits = (p: number, c: number): boolean => {
    if (c === transparent) return clearOk[p] === 1;
    const k = key[p];
    if (c === k) return true;
    return lossy && k >= 0 && free![p] === 1 && close![(k << 8) | c] !== 0;
  };
  /** The index a pixel is written with when nothing else decides: transparent where it may be (it repeats more), else the exact colour. */
  const preferred = (p: number): number => (transparent >= 0 && clearOk[p] ? transparent : key[p]);

  // Search state: an explicit stack of (node, position).
  const stackNode = new Int16Array(4096);
  const stackChild = new Int16Array(4096);

  /** The deepest entry that fits from `p` on, starting at root `root`. */
  const longest = (root: number, p: number): number => {
    // Greedy first: the exact (or else transparent) way as far as it goes.
    let node = root;
    for (let at = p + 1; at < count; at++) {
      let c = find(node, preferred(at));
      if (c < 0 && key[at] >= 0 && transparent >= 0 && clearOk[at]) c = find(node, key[at]);
      if (c < 0) break;
      node = c;
    }
    let best = node;
    if (!lossy && transparent < 0) return best;
    // Then a bounded depth-first search for something longer.
    let budget = BUDGET;
    let top = 0;
    stackNode[0] = root;
    stackChild[0] = -2; // -2: not started
    while (top >= 0 && budget > 0) {
      const n = stackNode[top];
      const at = p + depth[n];
      if (at >= count) {
        top--;
        continue;
      }
      let c = stackChild[top] === -2 ? firstChild[n] : sibling[stackChild[top]];
      while (c >= 0 && !fits(at, suffix[c])) c = sibling[c];
      if (c < 0) {
        top--;
        continue;
      }
      stackChild[top] = c;
      budget--;
      if (depth[c] > depth[best]) best = c;
      top++;
      stackNode[top] = c;
      stackChild[top] = -2;
    }
    return best;
  };

  const out = new Writer(count + 64);
  out.byte(minSize);
  // Data goes to `bits` first; sub-block lengths are put in at the end.
  const data = new Writer(count + 64);
  const emit = (code: number): void => data.put(code, size);
  reset();
  emit(clearCode);
  const bitsUsed = (): number => data.length * 8;
  let fullAt = -1;
  let rate = 0;
  let windowAt = 0;
  let windowBits = 0;
  let clearedAt = 0;
  let clearedBits = 0;
  let last = -1;
  const path = new Uint8Array(4096);
  for (let p = 0; p < count; ) {
    // Roots: every index the pixel may take.
    let best = -1;
    const pref = preferred(p);
    if (pref >= 0) best = longest(pref, p);
    const k = key[p];
    const other = pref === transparent ? k : transparent >= 0 && clearOk[p] ? transparent : -1;
    if (other >= 0) {
      const found = longest(other, p);
      if (best < 0 || depth[found] > depth[best]) best = found;
    }
    if (lossy && k >= 0 && free![p]) {
      // The nearest colours first; a few are enough.
      for (let i = near![k], end = Math.min(near![k + 1], i + ROOTS); i < end; i++) {
        const c = nearList![i];
        if (c === pref || c === transparent) continue;
        const found = longest(c, p);
        if (depth[found] > depth[best]) best = found;
      }
    }
    if (best < 0) throw new RangeError('a pixel has no index');
    // The code the decoder is about to make, the string before and its own first
    // index, may be used already (GIF89a, appendix F: the decoder can tell).
    let n = depth[best];
    let made = false;
    if (last >= 0 && next < 4096) {
      const m = depth[last];
      if (m + 1 > n && p + m < count) {
        let fitsAll = fits(p + m, path[0]);
        for (let i = 0; fitsAll && i < m; i++) fitsAll = fits(p + i, path[i]);
        if (fitsAll) {
          path[m] = path[0];
          n = m + 1;
          made = true;
        }
      }
    }
    // The indices of the chosen string, for the caller and for the new entry.
    if (!made) for (let c = best, i = n - 1; i >= 0; i--, c = prefix[c]) path[i] = suffix[c];
    for (let i = 0; i < n; i++) chosen[p + i] = path[i];
    emit(made ? next : best);
    if (made) best = next;
    if (last >= 0 && next < 4096) {
      // The entry the decoder makes now: the string before and the first index of this one.
      const slot = (last << 8) | path[0];
      if (stamp[slot] !== generation) {
        stamp[slot] = generation;
        child[slot] = next;
        suffix[next] = path[0];
        prefix[next] = last;
        depth[next] = depth[last] + 1;
        firstChild[next] = -1;
        sibling[next] = firstChild[last];
        firstChild[last] = next;
      } else {
        // The decoder still makes the entry, as a duplicate that is never used.
        suffix[next] = path[0];
        prefix[next] = last;
        depth[next] = depth[last] + 1;
        firstChild[next] = -1;
      }
      next++;
      if (next === 1 << size && size < 12) size++;
    }
    last = best;
    p += n;
    if (next === 4096) {
      // The dictionary is full. It is kept while it codes as well as it did
      // while it filled, and cleared when the pixels ahead stop fitting it.
      if (fullAt < 0) {
        fullAt = p;
        windowAt = p;
        windowBits = bitsUsed();
        rate = (windowBits - clearedBits) / Math.max(1, p - clearedAt);
      } else if (p - windowAt >= WINDOW) {
        const now = bitsUsed();
        if ((now - windowBits) / (p - windowAt) > rate * SLACK) {
          emit(clearCode);
          reset();
          last = -1;
          fullAt = -1;
          clearedAt = p;
          clearedBits = bitsUsed();
        } else {
          windowAt = p;
          windowBits = now;
        }
      }
    }
  }
  emit(stop);
  data.flush();
  for (let at = 0; at < data.length; at += 255) {
    const n = Math.min(255, data.length - at);
    out.byte(n);
    for (let i = 0; i < n; i++) out.byte(data.bytes[at + i]);
  }
  out.byte(0);
  return out.bytes.subarray(0, out.length);
}
