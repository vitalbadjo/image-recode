// Every file the encoder writes is opened by libwebp's decoder (dwebp), and
// the decoded samples must be exactly what the encoder believes it wrote.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeWebp } from '../../src/webp/encode.ts';
import { makeImage, toRgb, type Kind, type TestImage } from '../fixtures/synthetic.ts';
import { decodeWithLibwebp, encodeWithLibwebp, hasLibwebp, psnr } from './reference.ts';

const skip = hasLibwebp() ? false : 'libwebp tools (cwebp, dwebp) are not installed';

interface Reconstruction {
  y: Uint8Array;
  u: Uint8Array;
  v: Uint8Array;
  yStride: number;
  uvStride: number;
  modes4x4: Uint32Array;
}

/** 4x4 blocks coded with each subblock mode, summed over every round trip of this file. */
const modesSeen = new Uint32Array(10);

/** Encode, decode with dwebp and count samples that differ from the encoder's reconstruction. */
function roundTrip(image: TestImage, quality: number, only16x16 = false) {
  let rec: Reconstruction | undefined;
  const file = encodeWebp(image, { quality, tuning: { only16x16, inspect: (r) => (rec = r) } });
  const decoded = decodeWithLibwebp(file);
  assert.ok(rec, 'inspect hook was not called');
  rec.modes4x4.forEach((count, mode) => (modesSeen[mode] += count));
  const { width, height } = image;
  const cw = (width + 1) >> 1;
  const ch = (height + 1) >> 1;
  assert.equal(decoded.yuv.length, width * height + 2 * cw * ch);
  let mismatches = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (decoded.yuv[y * width + x] !== rec.y[(y + 1) * rec.yStride + x + 1]) mismatches++;
    }
  }
  const uOff = width * height;
  const vOff = uOff + cw * ch;
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const p = (y + 1) * rec.uvStride + x + 1;
      if (decoded.yuv[uOff + y * cw + x] !== rec.u[p]) mismatches++;
      if (decoded.yuv[vOff + y * cw + x] !== rec.v[p]) mismatches++;
    }
  }
  return { file, decoded, mismatches, db: psnr(toRgb(image), decoded.rgb) };
}

const cases: [Kind, number, number, number][] = [
  ['scene', 320, 240, 75],
  ['scene', 320, 240, 20],
  ['scene', 320, 240, 100],
  ['scene', 320, 240, 0],
  ['gradient', 256, 256, 80],
  ['noise', 96, 64, 95],
  ['noise', 96, 64, 10],
  ['noise', 64, 64, 100],
  ['flat', 80, 48, 75],
];

for (const [kind, width, height, quality] of cases) {
  test(`${kind} ${width}x${height} at quality ${quality} decodes to the encoder's own reconstruction`, { skip }, () => {
    const { decoded, mismatches } = roundTrip(makeImage(kind, width, height), quality);
    assert.equal(decoded.width, width);
    assert.equal(decoded.height, height);
    assert.equal(mismatches, 0);
  });
}

// Sizes that are not a multiple of 16 exercise the padding; 1x1 is the smallest legal frame.
const sizes: [number, number][] = [
  [1, 1],
  [2, 2],
  [1, 300],
  [255, 1],
  [15, 17],
  [16, 16],
  [17, 33],
  [33, 31],
  [101, 67],
];

for (const [width, height] of sizes) {
  test(`${width}x${height} (tiny or odd size) round-trips exactly`, { skip }, () => {
    for (const kind of ['scene', 'noise'] as const) {
      const { decoded, mismatches } = roundTrip(makeImage(kind, width, height, 3), 70);
      assert.equal(decoded.width, width);
      assert.equal(decoded.height, height);
      assert.equal(mismatches, 0, kind);
    }
  });
}

test('a 12.6 megapixel image encodes and decodes', { skip }, () => {
  const image = makeImage('scene', 4096, 3072);
  const { decoded, mismatches, db } = roundTrip(image, 75);
  assert.equal(decoded.width, 4096);
  assert.equal(decoded.height, 3072);
  assert.equal(mismatches, 0);
  assert.ok(db > 30, `PSNR ${db.toFixed(1)} dB`);
});

test('the widest frame the format allows (16383 pixels) encodes and decodes', { skip }, () => {
  const { decoded, mismatches } = roundTrip(makeImage('gradient', 16383, 40), 60);
  assert.equal(decoded.width, 16383);
  assert.equal(mismatches, 0);
});

test('higher quality means a bigger file and a closer image', { skip }, () => {
  const image = makeImage('scene', 384, 256);
  let lastSize = 0;
  let lastDb = 0;
  for (const quality of [10, 30, 50, 70, 85, 95]) {
    const { file, db } = roundTrip(image, quality);
    assert.ok(file.length > lastSize, `size at quality ${quality}`);
    assert.ok(db > lastDb, `PSNR at quality ${quality}`);
    lastSize = file.length;
    lastDb = db;
  }
});

test('flat and smooth images come out small and accurate', { skip }, () => {
  const flat = roundTrip(makeImage('flat', 640, 480), 75);
  // Mode bits use fixed probabilities, so even an empty frame costs ~4 bits per macroblock.
  assert.ok(flat.file.length < 700, `flat 640x480 took ${flat.file.length} bytes`);
  // The first macroblock's quantization error is inherited by all the others.
  assert.ok(flat.db > 40, `flat PSNR ${flat.db.toFixed(1)} dB`);
  const gradient = roundTrip(makeImage('gradient', 640, 480), 75);
  assert.ok(gradient.file.length < 6000, `gradient took ${gradient.file.length} bytes`);
  assert.ok(gradient.db > 38, `gradient PSNR ${gradient.db.toFixed(1)} dB`);
});

test('stays within reach of libwebp on a photo-like image', { skip }, () => {
  // A regression guard, not a benchmark: see scripts/bench.ts for real numbers.
  const image = makeImage('scene', 640, 480, 5);
  for (const quality of [50, 75, 90]) {
    const ours = roundTrip(image, quality);
    const ref = encodeWithLibwebp(image.data, image.width, image.height, quality);
    const refDb = psnr(toRgb(image), decodeWithLibwebp(ref).rgb);
    assert.ok(ours.db > refDb - 1.5, `quality ${quality}: ${ours.db.toFixed(2)} dB vs ${refDb.toFixed(2)} dB`);
    assert.ok(
      ours.file.length < ref.length * 1.4,
      `quality ${quality}: ${ours.file.length} bytes vs libwebp ${ref.length}`,
    );
  }
});

test('4x4 prediction: every one of the ten modes is used and decodes exactly', { skip }, () => {
  // Edges at many angles, so that each directional mode wins somewhere.
  const width = 320;
  const height = 240;
  const data = new Uint8Array(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const angle = (Math.floor(x / 40) + 8 * Math.floor(y / 40)) * 0.131;
      const along = x * Math.cos(angle) + y * Math.sin(angle);
      const v = 128 + 100 * Math.sin(along / 2.3) + 20 * Math.sin(x * 0.7) * Math.cos(y * 0.9);
      const p = (y * width + x) * 4;
      data[p] = Math.max(0, Math.min(255, v));
      data[p + 1] = Math.max(0, Math.min(255, v + 20 * Math.sin(y / 5)));
      data[p + 2] = Math.max(0, Math.min(255, 255 - v));
    }
  }
  for (const quality of [30, 75, 95]) {
    assert.equal(roundTrip({ data, width, height }, quality).mismatches, 0, `quality ${quality}`);
  }
  // Counted over this test and the ones above it.
  modesSeen.forEach((count, mode) => assert.ok(count > 0, `subblock mode ${mode} was never chosen`));
});

test('4x4 prediction makes a photo-like image smaller at the same accuracy', { skip }, () => {
  const image = makeImage('scene', 640, 480, 5);
  const now = roundTrip(image, 75);
  const before = roundTrip(image, 75, true);
  assert.equal(now.mismatches, 0);
  assert.equal(before.mismatches, 0, 'the 16x16-only path still decodes exactly');
  assert.ok(now.db > before.db - 0.3, `${now.db.toFixed(2)} dB vs ${before.db.toFixed(2)} dB`);
  assert.ok(now.file.length < before.file.length, `${now.file.length} bytes vs ${before.file.length}`);
});

test('the container is a well-formed RIFF file', () => {
  for (const [width, height] of [
    [4, 4],
    [5, 3],
    [640, 1],
  ]) {
    const file = encodeWebp(makeImage('scene', width, height));
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const tag = (at: number): string => String.fromCharCode(...file.subarray(at, at + 4));
    assert.equal(tag(0), 'RIFF');
    assert.equal(view.getUint32(4, true), file.length - 8);
    assert.equal(tag(8), 'WEBP');
    assert.equal(tag(12), 'VP8 ');
    const chunk = view.getUint32(16, true);
    assert.equal(file.length, 20 + chunk + (chunk & 1), 'chunk is padded to an even size');
    assert.equal(file.length % 2, 0);
    assert.equal(file[20] & 1, 0, 'key frame');
    assert.deepEqual([...file.subarray(23, 26)], [0x9d, 0x01, 0x2a], 'start code');
    assert.equal(view.getUint16(26, true) & 0x3fff, width);
    assert.equal(view.getUint16(28, true) & 0x3fff, height);
  }
});

test('the same input always gives the same bytes', () => {
  const image = makeImage('scene', 64, 48);
  assert.deepEqual(encodeWebp(image, { quality: 60 }), encodeWebp(image, { quality: 60 }));
});

test('impossible sizes are rejected', () => {
  const px = new Uint8Array(4);
  assert.throws(() => encodeWebp({ data: px, width: 0, height: 1 }), RangeError);
  assert.throws(() => encodeWebp({ data: px, width: 1, height: 0 }), RangeError);
  assert.throws(() => encodeWebp({ data: px, width: 16384, height: 1 }), RangeError);
  assert.throws(() => encodeWebp({ data: px, width: 2, height: 2 }), RangeError, 'buffer too short');
});

test('when the block modes do not fit the first partition, the frame is coded with one mode per macroblock', { skip }, () => {
  // The format gives the first partition 19 bits of size. A detailed picture
  // of some tens of megapixels overflows it with 4x4 prediction; here the
  // limit is lowered so that a small picture does.
  const image = makeImage('noise', 160, 120);
  const normal = encodeWebp(image, { quality: 90 });
  // Bytes 20..22 of a simple file are the frame tag; its upper 19 bits are the size of the first partition.
  const partition = (file: Uint8Array): number => (file[20] | (file[21] << 8) | (file[22] << 16)) >> 5;
  const limited = encodeWebp(image, { quality: 90, tuning: { firstPartitionLimit: partition(normal) } });
  const coarse = encodeWebp(image, { quality: 90, tuning: { only16x16: true } });
  assert.ok(partition(coarse) < partition(normal));
  assert.notDeepEqual(limited, normal);
  assert.deepEqual(limited, coarse);
  const decoded = decodeWithLibwebp(limited);
  assert.equal(decoded.width, 160);
  assert.equal(decoded.height, 120);
  // If even that does not fit, the encoder says so.
  assert.throws(() => encodeWebp(image, { quality: 90, tuning: { firstPartitionLimit: 10 } }), RangeError);
});
