// Alpha channel for lossy WebP: the 'ALPH' chunk.
//
// The alpha plane is stored without loss as a WebP lossless image stream whose
// green channel carries the alpha values (RFC 9649, sections 2.7.1.2 and 3).
// This writer uses a small part of that format: one prefix code group, no
// transforms, no colour cache, and backward references only to the pixel on
// the left and the pixel above. That is enough to make flat areas (fully
// opaque, fully transparent) almost free and to keep soft edges exact.

/** Least-significant-bit-first bit writer, as the lossless format requires. */
export class BitWriter {
  private bytes: Uint8Array;
  private length = 0;
  private acc = 0;
  private count = 0;

  constructor(capacity: number) {
    this.bytes = new Uint8Array(Math.max(64, capacity));
  }

  /** Append the `bits` low bits of `value` (at most 16). */
  put(value: number, bits: number): void {
    this.acc |= value << this.count;
    this.count += bits;
    while (this.count >= 8) {
      if (this.length === this.bytes.length) {
        const grown = new Uint8Array(this.bytes.length * 2);
        grown.set(this.bytes);
        this.bytes = grown;
      }
      this.bytes[this.length++] = this.acc & 255;
      this.acc >>>= 8;
      this.count -= 8;
    }
  }

  finish(): Uint8Array {
    if (this.count > 0) this.put(0, 8 - this.count);
    return this.bytes.subarray(0, this.length);
  }
}

export interface PrefixCode {
  /** Code length per symbol; 0 means the symbol is not used. */
  lengths: Uint8Array;
  /** Code bits per symbol, already reversed for the LSB-first writer. */
  codes: Uint16Array;
  /** A code with one symbol takes no bits in the stream. */
  single: boolean;
}

/** Huffman code lengths for a histogram, no longer than `limit` bits. */
export function codeLengths(histogram: Uint32Array, limit: number): Uint8Array {
  const size = histogram.length;
  const lengths = new Uint8Array(size);
  const used: number[] = [];
  for (let s = 0; s < size; s++) if (histogram[s] > 0) used.push(s);
  if (used.length < 2) {
    lengths[used[0] ?? 0] = 1;
    return lengths;
  }
  // Raising the smallest counts flattens the tree until it fits the limit.
  for (let floor = 1; ; floor *= 2) {
    const weight: number[] = used.map((s) => Math.max(histogram[s], floor));
    const parent: number[] = new Array<number>(used.length).fill(-1);
    const alive: number[] = used.map((_, i) => i);
    while (alive.length > 1) {
      // Take the two lightest nodes.
      let a = 0;
      let b = 1;
      if (weight[alive[b]] < weight[alive[a]]) [a, b] = [b, a];
      for (let i = 2; i < alive.length; i++) {
        const w = weight[alive[i]];
        if (w < weight[alive[a]]) {
          b = a;
          a = i;
        } else if (w < weight[alive[b]]) {
          b = i;
        }
      }
      const node = weight.length;
      weight.push(weight[alive[a]] + weight[alive[b]]);
      parent.push(-1);
      parent[alive[a]] = node;
      parent[alive[b]] = node;
      alive[Math.min(a, b)] = node;
      alive.splice(Math.max(a, b), 1);
    }
    let deepest = 0;
    for (let i = 0; i < used.length; i++) {
      let depth = 0;
      for (let n = i; parent[n] >= 0; n = parent[n]) depth++;
      lengths[used[i]] = depth;
      if (depth > deepest) deepest = depth;
    }
    if (deepest <= limit) return lengths;
  }
}

/** Canonical prefix code from code lengths (shorter codes first, then by symbol). */
export function buildCode(lengths: Uint8Array): PrefixCode {
  const codes = new Uint16Array(lengths.length);
  let usedSymbols = 0;
  let next = 0;
  for (let bits = 1; bits <= 15; bits++) {
    for (let s = 0; s < lengths.length; s++) {
      if (lengths[s] !== bits) continue;
      usedSymbols++;
      let reversed = 0;
      for (let i = 0; i < bits; i++) reversed |= ((next >> i) & 1) << (bits - 1 - i);
      codes[s] = reversed;
      next++;
    }
    next <<= 1;
  }
  return { lengths, codes, single: usedSymbols === 1 };
}

const CODE_LENGTH_ORDER = [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

/** Write the description of a prefix code (RFC 9649, section 3.7.2.1). */
export function writeCode(out: BitWriter, code: PrefixCode): void {
  const { lengths } = code;
  const used: number[] = [];
  for (let s = 0; s < lengths.length; s++) if (lengths[s] > 0) used.push(s);

  if (used.length <= 2 && used[used.length - 1] < 256) {
    // Simple code: one or two symbols, each one bit long.
    out.put(1, 1);
    out.put(used.length - 1, 1);
    if (used[0] < 2) {
      out.put(0, 1);
      out.put(used[0], 1);
    } else {
      out.put(1, 1);
      out.put(used[0], 8);
    }
    if (used.length === 2) out.put(used[1], 8);
    return;
  }

  // Normal code: the code lengths are themselves prefix coded, with runs of
  // zeros written as symbols 17 (3..10 zeros) and 18 (11..138 zeros).
  const symbols: number[] = [];
  const extras: number[] = [];
  for (let s = 0; s < lengths.length; ) {
    if (lengths[s] !== 0) {
      symbols.push(lengths[s++]);
      extras.push(0);
      continue;
    }
    let run = 1;
    while (s + run < lengths.length && lengths[s + run] === 0) run++;
    s += run;
    while (run >= 11) {
      const take = Math.min(run, 138);
      symbols.push(18);
      extras.push(take - 11);
      run -= take;
    }
    if (run >= 3) {
      symbols.push(17);
      extras.push(run - 3);
      run = 0;
    }
    for (; run > 0; run--) {
      symbols.push(0);
      extras.push(0);
    }
  }
  const histogram = new Uint32Array(19);
  for (const symbol of symbols) histogram[symbol]++;
  const lengthCode = buildCode(codeLengths(histogram, 7));

  let count = 19;
  while (count > 4 && lengthCode.lengths[CODE_LENGTH_ORDER[count - 1]] === 0) count--;
  out.put(0, 1);
  out.put(count - 4, 4);
  for (let i = 0; i < count; i++) out.put(lengthCode.lengths[CODE_LENGTH_ORDER[i]], 3);
  out.put(0, 1); // every symbol of the alphabet gets a length
  for (let i = 0; i < symbols.length; i++) {
    const symbol = symbols[i];
    if (!lengthCode.single) out.put(lengthCode.codes[symbol], lengthCode.lengths[symbol]);
    if (symbol === 17) out.put(extras[i], 3);
    else if (symbol === 18) out.put(extras[i], 7);
  }
}

/** Subtract the prediction of the chosen filter from every alpha value. */
function filter(alpha: Uint8Array, width: number, height: number, method: number, out: Uint8Array): void {
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      let prediction = 0;
      if (method !== 0 && i !== 0) {
        if (y === 0) prediction = alpha[i - 1];
        else if (x === 0) prediction = alpha[i - width];
        else if (method === 1) prediction = alpha[i - 1];
        else if (method === 2) prediction = alpha[i - width];
        else {
          const gradient = alpha[i - 1] + alpha[i - width] - alpha[i - width - 1];
          prediction = gradient < 0 ? 0 : gradient > 255 ? 255 : gradient;
        }
      }
      out[i] = (alpha[i] - prediction) & 255;
    }
  }
}

const MAX_COPY = 4096;
const COPY = 0x8000;
const FROM_LEFT = 0x4000;

/**
 * Turn values into literals and copies. A token below 256 is a literal;
 * otherwise it is COPY | (FROM_LEFT or 0) | (length - 1).
 */
function tokenize(values: Uint8Array, width: number, tokens: Uint16Array): number {
  const total = values.length;
  let count = 0;
  for (let i = 0; i < total; ) {
    const limit = Math.min(MAX_COPY, total - i);
    let left = 0;
    if (i >= 1) while (left < limit && values[i + left] === values[i + left - 1]) left++;
    let above = 0;
    if (width > 1 && i >= width) {
      while (above < limit && values[i + above] === values[i + above - width]) above++;
    }
    const length = Math.max(left, above);
    if (length >= 3) {
      tokens[count++] = COPY | (left >= above ? FROM_LEFT : 0) | (length - 1);
      i += length;
    } else {
      tokens[count++] = values[i++];
    }
  }
  return count;
}

/** Prefix symbol and extra bits for a copy length (RFC 9649, table 4). */
export function lengthPrefix(length: number): { symbol: number; bits: number; extra: number } {
  const d = length - 1;
  if (d < 4) return { symbol: d, bits: 0, extra: 0 };
  const high = 31 - Math.clz32(d);
  const bits = high - 1;
  return { symbol: 2 * high + ((d >> bits) & 1), bits, extra: d & ((1 << bits) - 1) };
}

/** Rough size in bits of a token list, to choose between filters. */
function estimate(histogram: Uint32Array, total: number): number {
  let bits = 0;
  for (const n of histogram) if (n > 0) bits -= n * Math.log2(n / total);
  return bits;
}

/**
 * Encode an alpha plane as the payload of an 'ALPH' chunk.
 * @param alpha one byte per pixel, rows top to bottom
 */
export function encodeAlpha(alpha: Uint8Array, width: number, height: number): Uint8Array {
  const total = width * height;
  let best: { method: number; tokens: Uint16Array<ArrayBuffer>; count: number; green: Uint32Array; cost: number } | undefined;
  let scratch = new Uint8Array(total);
  let tokens = new Uint16Array(total);
  // 0: no filter, 1: horizontal, 2: vertical, 3: gradient.
  for (let method = 0; method < 4; method++) {
    filter(alpha, width, height, method, scratch);
    const count = tokenize(scratch, width, tokens);
    const green = new Uint32Array(256 + 24);
    let extraBits = 0;
    for (let i = 0; i < count; i++) {
      const token = tokens[i];
      if (token < 256) {
        green[token]++;
      } else {
        const prefix = lengthPrefix((token & 0xfff) + 1);
        green[256 + prefix.symbol]++;
        extraBits += prefix.bits + 1;
      }
    }
    const cost = estimate(green, count) + extraBits;
    if (!best || cost < best.cost) {
      const spare = best ? best.tokens : new Uint16Array(total);
      best = { method, tokens, count, green, cost };
      tokens = spare;
    }
  }
  // Lets go of the buffer (one byte per pixel) before the rest of the work.
  // oxlint-disable-next-line no-useless-assignment
  scratch = new Uint8Array(0);
  if (!best) throw new RangeError('empty alpha plane');

  const distance = new Uint32Array(40);
  for (let i = 0; i < best.count; i++) {
    const token = best.tokens[i];
    // Distance code 1 is the pixel above, code 2 the pixel on the left;
    // their prefix symbols are 0 and 1, without extra bits.
    if (token >= 256) distance[token & FROM_LEFT ? 1 : 0]++;
  }
  const greenCode = buildCode(codeLengths(best.green, 15));
  const distanceCode = buildCode(codeLengths(distance, 15));
  const zero = buildCode(codeLengths(new Uint32Array(256), 15));

  const out = new BitWriter(Math.ceil(best.cost / 8) + 256);
  out.put(1 | (best.method << 2), 8); // chunk header: lossless compression, filter method
  out.put(0, 1); // no transforms
  out.put(0, 1); // no colour cache
  out.put(0, 1); // one prefix code group for the whole image
  writeCode(out, greenCode);
  writeCode(out, zero); // red
  writeCode(out, zero); // blue
  writeCode(out, zero); // alpha of the carrier image
  writeCode(out, distanceCode);
  for (let i = 0; i < best.count; i++) {
    const token = best.tokens[i];
    if (token < 256) {
      if (!greenCode.single) out.put(greenCode.codes[token], greenCode.lengths[token]);
      continue;
    }
    const prefix = lengthPrefix((token & 0xfff) + 1);
    const symbol = 256 + prefix.symbol;
    if (!greenCode.single) out.put(greenCode.codes[symbol], greenCode.lengths[symbol]);
    if (prefix.bits > 0) out.put(prefix.extra, prefix.bits);
    const from = token & FROM_LEFT ? 1 : 0;
    if (!distanceCode.single) out.put(distanceCode.codes[from], distanceCode.lengths[from]);
  }
  const packed = out.finish();
  if (packed.length <= total) return packed;

  // Incompressible (tiny or noisy): store the plane as it is.
  const raw = new Uint8Array(total + 1);
  raw.set(alpha, 1);
  return raw;
}
