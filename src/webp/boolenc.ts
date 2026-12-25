// Boolean entropy encoder, RFC 6386 section 7.3.
//
// Every bit of a VP8 partition goes through this arithmetic coder together
// with the probability (out of 256) that the bit is zero.

export class BoolEncoder {
  private out: Uint8Array;
  private pos = 0;
  private range = 255;
  private bottom = 0;
  private bitCount = 24;

  constructor(initialSize = 1024) {
    this.out = new Uint8Array(initialSize);
  }

  private push(byte: number): void {
    if (this.pos === this.out.length) {
      const grown = new Uint8Array(this.out.length * 2);
      grown.set(this.out);
      this.out = grown;
    }
    this.out[this.pos++] = byte;
  }

  /** Propagate a carry into the bytes already written. */
  private addOne(): void {
    let q = this.pos - 1;
    while (q >= 0 && this.out[q] === 255) this.out[q--] = 0;
    if (q >= 0) this.out[q]++;
  }

  /** Write one bit; `prob` is the probability (1..255, out of 256) of a zero. */
  put(prob: number, bit: number): void {
    const split = 1 + (((this.range - 1) * prob) >> 8);
    let range: number;
    let bottom = this.bottom;
    if (bit) {
      bottom = (bottom + split) >>> 0;
      range = this.range - split;
    } else {
      range = split;
    }
    while (range < 128) {
      range <<= 1;
      if (bottom & 0x80000000) this.addOne();
      bottom = (bottom << 1) >>> 0;
      if (--this.bitCount === 0) {
        this.push(bottom >>> 24);
        bottom &= 0xffffff;
        this.bitCount = 8;
      }
    }
    this.range = range;
    this.bottom = bottom;
  }

  /** Unsigned literal of `bits` bits, most significant first, at even odds. */
  literal(value: number, bits: number): void {
    for (let i = bits - 1; i >= 0; i--) this.put(128, (value >> i) & 1);
  }

  /** Flush the coder; call exactly once. Returns the finished partition. */
  finish(): Uint8Array {
    let c = this.bitCount;
    let v = this.bottom;
    if (v & (1 << (32 - c))) this.addOne();
    v = (v << (c & 7)) >>> 0;
    c >>= 3;
    while (--c >= 0) v = (v << 8) >>> 0;
    for (c = 0; c < 4; c++) {
      this.push(v >>> 24);
      v = (v << 8) >>> 0;
    }
    return this.out.subarray(0, this.pos);
  }
}
