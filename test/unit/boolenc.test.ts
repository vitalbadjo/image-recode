import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BoolEncoder } from '../../src/webp/boolenc.ts';

/** Boolean decoder as specified in RFC 6386, section 7.3. */
class BoolDecoder {
  private input: Uint8Array;
  private pos = 2;
  private range = 255;
  private value: number;
  private bitCount = 0;

  constructor(input: Uint8Array) {
    this.input = input;
    this.value = ((input[0] ?? 0) << 8) | (input[1] ?? 0);
  }

  get(prob: number): number {
    const split = 1 + (((this.range - 1) * prob) >> 8);
    const bigSplit = split << 8;
    let bit = 0;
    if (this.value >= bigSplit) {
      bit = 1;
      this.range -= split;
      this.value -= bigSplit;
    } else {
      this.range = split;
    }
    while (this.range < 128) {
      this.value <<= 1;
      this.range <<= 1;
      if (++this.bitCount === 8) {
        this.bitCount = 0;
        this.value |= this.input[this.pos++] ?? 0;
      }
    }
    return bit;
  }
}

function lcg(seed: number): () => number {
  let s = seed;
  return () => (s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff;
}

test('bits survive a round trip through the RFC decoder', () => {
  const rnd = lcg(7);
  const count = 200_000;
  const probs = new Uint8Array(count);
  const bits = new Uint8Array(count);
  const encoder = new BoolEncoder(16);
  for (let i = 0; i < count; i++) {
    probs[i] = 1 + Math.floor(rnd() * 255);
    // Mostly follow the probability, so that both likely and unlikely symbols occur.
    bits[i] = rnd() * 256 < probs[i] ? 0 : 1;
    if (rnd() < 0.05) bits[i] ^= 1;
    encoder.put(probs[i], bits[i]);
  }
  const decoder = new BoolDecoder(encoder.finish());
  for (let i = 0; i < count; i++) {
    assert.equal(decoder.get(probs[i]), bits[i], `bit ${i}`);
  }
});

test('extreme probabilities and long runs trigger carries without corruption', () => {
  const encoder = new BoolEncoder(16);
  const plan: [number, number][] = [];
  for (let i = 0; i < 5000; i++) plan.push([255, 1]);
  for (let i = 0; i < 5000; i++) plan.push([1, 0]);
  for (let i = 0; i < 5000; i++) plan.push([i % 2 ? 254 : 2, i % 3 ? 1 : 0]);
  for (const [prob, bit] of plan) encoder.put(prob, bit);
  const decoder = new BoolDecoder(encoder.finish());
  for (const [prob, bit] of plan) assert.equal(decoder.get(prob), bit);
});

test('literals are written most significant bit first', () => {
  const encoder = new BoolEncoder();
  encoder.literal(0b1011001, 7);
  encoder.literal(1, 1);
  encoder.literal(63, 6);
  const decoder = new BoolDecoder(encoder.finish());
  const read = (bits: number): number => {
    let v = 0;
    for (let i = 0; i < bits; i++) v = (v << 1) | decoder.get(128);
    return v;
  };
  assert.equal(read(7), 0b1011001);
  assert.equal(read(1), 1);
  assert.equal(read(6), 63);
});

test('a likely bit costs less than an unlikely one', () => {
  const size = (bit: number): number => {
    const encoder = new BoolEncoder();
    for (let i = 0; i < 8000; i++) encoder.put(250, bit);
    return encoder.finish().length;
  };
  assert.ok(size(0) < 100, 'likely zeros should compress to a few dozen bytes');
  assert.ok(size(1) > 4000, 'unlikely ones cost several bits each');
});
