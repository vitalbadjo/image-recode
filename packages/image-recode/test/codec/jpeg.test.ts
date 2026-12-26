// Every file the JPEG encoder writes is opened by Pillow, a decoder that
// shares no code with it, and the decoded picture must be the one put in.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JPEG_MAX_SIDE, encodeJpeg, huffman } from '../../src/jpeg/encode.ts';
import { hasPillow } from '../metadata/tools.ts';
import { makeImage, toRgb, type Kind } from '../fixtures/synthetic.ts';
import { checksum, decodeWithPillow, pattern, segments } from './jpeg-reference.ts';
import { psnr } from './reference.ts';

const skip = hasPillow() ? false : 'Pillow is not installed';

/** [kind, width, height, quality, colour, least PSNR in dB]. */
const cases: [Kind, number, number, number, '4:2:0' | '4:4:4', number][] = [
  ['scene', 320, 240, 80, '4:2:0', 29],
  ['scene', 320, 240, 80, '4:4:4', 31],
  ['scene', 317, 243, 50, '4:2:0', 26],
  ['scene', 320, 240, 100, '4:4:4', 44],
  ['scene', 320, 240, 100, '4:2:0', 32],
  ['scene', 320, 240, 1, '4:2:0', 17],
  ['scene', 320, 240, 0, '4:4:4', 17],
  ['gradient', 256, 256, 80, '4:2:0', 38],
  ['gradient', 255, 257, 30, '4:4:4', 33],
  ['flat', 1, 1, 80, '4:2:0', 40],
  ['flat', 1, 1, 100, '4:4:4', 40],
  ['flat', 2, 3, 1, '4:2:0', 20],
  ['scene', 1, 97, 80, '4:2:0', 20],
  ['scene', 97, 1, 80, '4:4:4', 20],
  ['scene', 17, 33, 90, '4:2:0', 24],
  ['scene', 15, 9, 90, '4:4:4', 28],
  ['noise', 96, 64, 100, '4:4:4', 40],
  ['noise', 97, 65, 95, '4:4:4', 30],
  ['noise', 97, 65, 100, '4:2:0', 11],
  ['noise', 97, 65, 1, '4:2:0', 9],
  ['noise', 33, 17, 50, '4:4:4', 13],
];

for (const [kind, width, height, quality, chroma, least] of cases) {
  test(`Pillow opens ${kind} ${width}x${height}, quality ${quality}, ${chroma}`, { skip }, () => {
    const image = makeImage(kind, width, height);
    const file = encodeJpeg(image, { quality, chroma });
    const decoded = decodeWithPillow(file);
    assert.equal(decoded.format, 'JPEG');
    assert.equal(decoded.mode, 'RGB');
    assert.deepEqual([decoded.width, decoded.height], [width, height]);
    assert.equal(decoded.progressive, false);
    const db = psnr(toRgb(image), decoded.rgb);
    assert.ok(db >= least, `PSNR ${db.toFixed(2)} dB, expected at least ${least}`);
  });
}

test('the file is baseline JPEG in JFIF: one frame, two step tables, four Huffman tables', () => {
  for (const chroma of ['4:2:0', '4:4:4'] as const) {
    const file = encodeJpeg(makeImage('scene', 70, 50), { chroma });
    assert.deepEqual([...file.subarray(0, 2)], [0xff, 0xd8]);
    assert.deepEqual([...file.subarray(-2)], [0xff, 0xd9]);
    const found = segments(file);
    assert.deepEqual(
      found.map(([marker]) => marker),
      [0xe0, 0xdb, 0xdb, 0xc0, 0xc4, 0xc4, 0xc4, 0xc4, 0xda],
    );
    assert.equal(Buffer.from(found[0][1].subarray(0, 5)).toString('latin1'), 'JFIF\0');
    const frame = found[3][1];
    assert.deepEqual([...frame.subarray(0, 6)], [8, 0, 50, 0, 70, 3], '8 bits, 50 rows, 70 columns, 3 components');
    assert.deepEqual([...frame.subarray(6)], [1, chroma === '4:4:4' ? 0x11 : 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
    for (const [marker, payload] of found) {
      if (marker !== 0xc4) continue;
      const codes = payload.subarray(1, 17).reduce((sum, count) => sum + count, 0);
      assert.equal(payload.length, 17 + codes);
    }
  }
});

test('no marker appears inside the image data: every FF byte there is followed by 00', () => {
  const file = encodeJpeg(makeImage('noise', 64, 64), { quality: 100 });
  const scan = file.indexOf(0xda, 2);
  let stuffed = 0;
  for (let i = scan + 13; i < file.length - 2; i++) {
    if (file[i] !== 0xff) continue;
    assert.equal(file[i + 1], 0, `byte ${i}`);
    stuffed++;
  }
  assert.ok(stuffed > 0, 'the image is noisy enough to need it');
});

test('quality: steps of 1 at 100, larger steps and smaller files below', () => {
  const image = makeImage('scene', 160, 120);
  const table = (quality: number): Uint8Array => segments(encodeJpeg(image, { quality }))[1][1].subarray(1);
  assert.ok(table(100).every((step) => step === 1));
  assert.ok(table(90).every((step, k) => step > 1 && step <= table(50)[k] && table(50)[k] < table(0)[k]));
  assert.ok(table(0)[0] > 150);
  let last = 0;
  for (const quality of [0, 10, 30, 50, 70, 80, 90, 95, 100]) {
    const { length } = encodeJpeg(image, { quality });
    assert.ok(length > last, `quality ${quality}: ${length} bytes after ${last}`);
    last = length;
  }
  assert.deepEqual(encodeJpeg(image), encodeJpeg(image, { quality: 80, chroma: '4:2:0' }), 'the defaults');
  assert.deepEqual(encodeJpeg(image, { quality: 150 }), encodeJpeg(image, { quality: 100 }));
});

test('transparent pixels show the background: white unless another colour is given', { skip }, () => {
  const width = 48;
  const height = 32;
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const x = i % width;
    // Left: opaque blue. Middle: half-transparent red. Right: fully transparent black.
    data.set(x < 16 ? [0, 0, 255, 255] : x < 32 ? [255, 0, 0, 128] : [0, 0, 0, 0], i * 4);
  }
  const at = (rgb: Uint8Array, x: number): number[] => [...rgb.subarray((16 * width + x) * 3, (16 * width + x) * 3 + 3)];
  const near = (actual: number[], expected: number[]): void => {
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(actual[c] - expected[c]) <= 3, `${actual} is not ${expected}`);
  };
  const white = decodeWithPillow(encodeJpeg({ data, width, height }, { quality: 100, chroma: '4:4:4' })).rgb;
  near(at(white, 8), [0, 0, 255]);
  near(at(white, 24), [255, 127, 127]);
  near(at(white, 40), [255, 255, 255]);
  const green = decodeWithPillow(encodeJpeg({ data, width, height }, { quality: 100, chroma: '4:4:4', background: [0, 200, 0] })).rgb;
  near(at(green, 8), [0, 0, 255]);
  near(at(green, 24), [128, 100, 0]);
  near(at(green, 40), [0, 200, 0]);
});

test('sizes a JPEG cannot store are refused', () => {
  const data = new Uint8Array(16);
  assert.throws(() => encodeJpeg({ data, width: 0, height: 2 }), RangeError);
  assert.throws(() => encodeJpeg({ data, width: JPEG_MAX_SIDE + 1, height: 1 }), RangeError);
  assert.throws(() => encodeJpeg({ data, width: 4, height: 4 }), RangeError, 'fewer pixels than the size says');
});

test('a long image keeps its symbols while the tables are unknown: the buffers grow', { skip }, () => {
  // 8 pixels wide: the first guess of the buffer sizes is the smallest there is.
  const image = makeImage('noise', 8, 4096);
  const decoded = decodeWithPillow(encodeJpeg(image, { quality: 100, chroma: '4:4:4' }));
  assert.ok(psnr(toRgb(image), decoded.rgb) > 40);
});

test('Huffman codes: at most 16 bits, no code of all ones, none a prefix of another', () => {
  const sets: number[][] = [
    // Counts that grow like Fibonacci numbers make the deepest tree there is.
    Array.from({ length: 256 }, (_, i) => (i < 40 ? Math.round(1.618 ** i) : 0)),
    Array.from({ length: 256 }, (_, i) => i + 1),
    Array.from({ length: 256 }, (_, i) => (i === 7 ? 5 : 0)),
    Array.from({ length: 256 }, (_, i) => (i < 2 ? 1 : 0)),
    Array.from({ length: 256 }, () => 1),
  ];
  for (const counts of sets) {
    const table = huffman(counts);
    const codes: string[] = [];
    for (let symbol = 0; symbol < 256; symbol++) {
      assert.equal(table.length[symbol] > 0, counts[symbol] > 0, `symbol ${symbol}`);
      if (!counts[symbol]) continue;
      assert.ok(table.length[symbol] <= 16);
      const code = table.code[symbol].toString(2).padStart(table.length[symbol], '0');
      assert.ok(code.includes('0'), 'all ones is reserved');
      codes.push(code);
    }
    codes.sort();
    for (let i = 1; i < codes.length; i++) assert.ok(!codes[i].startsWith(codes[i - 1]), `${codes[i - 1]} is a prefix of ${codes[i]}`);
    assert.equal(table.values.length, codes.length);
    assert.equal(table.bits.length, 17);
    // A rarer symbol never has a shorter code.
    for (let a = 0; a < 256; a++) for (let b = 0; b < 256; b++) if (counts[a] > counts[b] && counts[b]) assert.ok(table.length[a] <= table.length[b]);
  }
});

test('the step tables do not depend on the last bit of Math.pow', () => {
  // The encoder puts (distance / 98) ^ 0.7 on a grid of 1/4096; engines may
  // differ in the last bit of the power, which matters only next to a half.
  for (let v = 0; v < 8; v++) {
    for (let u = 0; u < 8; u++) {
      const exact = Math.pow((u * u + v * v) / 98, 0.7) * 4096;
      assert.ok(Math.abs(exact - Math.floor(exact) - 0.5) > 1e-6, `${u},${v}`);
    }
  }
});

test('the same pixels give the same bytes everywhere: checksums of four files', () => {
  // The manual page in test/browser shows the same four checksums in a browser.
  const data = pattern(331, 257);
  const sums: string[] = [];
  for (const chroma of ['4:2:0', '4:4:4'] as const) {
    for (const quality of [80, 37.5]) sums.push(checksum(encodeJpeg({ data, width: 331, height: 257 }, { quality, chroma })));
  }
  assert.deepEqual(sums, EXPECTED);
});

/** Change these, and the copy in test/browser/manual.html, only when the encoder's output is meant to change. */
const EXPECTED = ['a3b420daff1d4a08', '07fbc0c59e32d167', '35b9a38752a6b1f2', 'c08768a29c0b5977'];
