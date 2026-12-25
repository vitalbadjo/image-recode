// Transparency: the alpha plane must come back from libwebp's decoder
// exactly, whatever the colour quality is.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeWebp } from '../../src/webp/encode.ts';
import { makeImage, type TestImage } from '../fixtures/synthetic.ts';
import { decodeRgbaWithLibwebp, decodeWithLibwebp, hasLibwebp } from './reference.ts';

const skip = hasLibwebp() ? false : 'libwebp tools (cwebp, dwebp) are not installed';

type AlphaKind = 'disc' | 'soft' | 'noise' | 'uniform' | 'columns' | 'one-pixel' | 'clear';

/** A test image with an alpha channel of the given character. */
function withAlpha(kind: AlphaKind, width: number, height: number): TestImage {
  const image = makeImage('scene', width, height, 11);
  let seed = 12345;
  const rnd = (): number => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 8) & 255;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4 + 3;
      const r = Math.hypot(x - width / 2, y - height / 2);
      const edge = Math.min(width, height) * 0.4;
      if (kind === 'disc') image.data[i] = r < edge ? 255 : 0;
      else if (kind === 'soft') image.data[i] = Math.max(0, Math.min(255, Math.round((edge - r) * 12 + 128)));
      else if (kind === 'noise') image.data[i] = rnd();
      else if (kind === 'uniform') image.data[i] = 128;
      else if (kind === 'columns') image.data[i] = (x * 37) & 255;
      else if (kind === 'one-pixel') image.data[i] = x === width - 1 && y === height - 1 ? 254 : 255;
      else image.data[i] = 0;
    }
  }
  return image;
}

function alphaErrors(image: TestImage, quality: number): { errors: number; size: number; rgba: Uint8Array } {
  const file = encodeWebp(image, { quality });
  const decoded = decodeRgbaWithLibwebp(file);
  assert.equal(decoded.width, image.width);
  assert.equal(decoded.height, image.height);
  let errors = 0;
  for (let i = 3; i < image.data.length; i += 4) if (decoded.rgba[i] !== image.data[i]) errors++;
  return { errors, size: file.length, rgba: decoded.rgba };
}

const kinds: AlphaKind[] = ['disc', 'soft', 'noise', 'uniform', 'columns', 'one-pixel', 'clear'];
const sizes: [number, number][] = [
  [200, 150],
  [1, 1],
  [1, 40],
  [40, 1],
  [2, 3],
  [17, 33],
  [129, 65],
];

for (const kind of kinds) {
  test(`alpha "${kind}" survives exactly at every size`, { skip }, () => {
    for (const [width, height] of sizes) {
      for (const quality of [5, 80]) {
        const { errors } = alphaErrors(withAlpha(kind, width, height), quality);
        assert.equal(errors, 0, `${width}x${height} at quality ${quality}`);
      }
    }
  });
}

test('soft, half-transparent edges keep their exact values and visible colour', { skip }, () => {
  const image = withAlpha('soft', 320, 240);
  const partial = image.data.filter((_, i) => i % 4 === 3 && image.data[i] > 0 && image.data[i] < 255).length;
  assert.ok(partial > 500, `only ${partial} half-transparent pixels in the test image`);
  const { errors, rgba } = alphaErrors(image, 80);
  assert.equal(errors, 0);
  // Visible pixels are as accurate as in the same image encoded without transparency.
  const opaque = decodeWithLibwebp(encodeWebp(makeImage('scene', 320, 240, 11), { quality: 80 })).rgb;
  const source = makeImage('scene', 320, 240, 11).data;
  let withAlphaError = 0;
  let opaqueError = 0;
  let count = 0;
  for (let i = 0, p = 0; i < image.data.length; i += 4, p += 3) {
    if (image.data[i + 3] < 32) continue;
    for (let c = 0; c < 3; c++) {
      withAlphaError += (source[i + c] - rgba[i + c]) ** 2;
      opaqueError += (source[i + c] - opaque[p + c]) ** 2;
    }
    count += 3;
  }
  const db = (sum: number): number => 10 * Math.log10((255 * 255) / (sum / count));
  assert.ok(
    db(withAlphaError) > db(opaqueError) - 0.5,
    `visible pixels: ${db(withAlphaError).toFixed(1)} dB with transparency, ${db(opaqueError).toFixed(1)} dB without`,
  );
});

test('flat transparency costs almost nothing, a large mask stays small', { skip }, () => {
  const opaque = encodeWebp(makeImage('scene', 640, 480, 11), { quality: 75 }).length;
  const disc = alphaErrors(withAlpha('disc', 640, 480), 75);
  assert.equal(disc.errors, 0);
  assert.ok(disc.size < opaque, `a cut-out (${disc.size}) should be smaller than the full image (${opaque})`);
  const one = alphaErrors(withAlpha('one-pixel', 640, 480), 75);
  assert.ok(one.size - opaque < 200, `one transparent pixel added ${one.size - opaque} bytes`);
});

test('a 12.6 megapixel image with soft transparency encodes and decodes', { skip }, () => {
  const { errors } = alphaErrors(withAlpha('soft', 4096, 3072), 75);
  assert.equal(errors, 0);
});

test('opaque images stay in the simple format, transparent ones use the extended one', () => {
  const tag = (file: Uint8Array, at: number): string => String.fromCharCode(...file.subarray(at, at + 4));
  const opaque = encodeWebp(makeImage('scene', 33, 17));
  assert.equal(tag(opaque, 12), 'VP8 ');
  const image = withAlpha('soft', 33, 17);
  const file = encodeWebp(image);
  assert.equal(tag(file, 12), 'VP8X');
  assert.equal(file[20] & 0x10, 0x10, 'alpha flag');
  assert.equal(file[24] | (file[25] << 8) | (file[26] << 16), 32, 'canvas width minus one');
  assert.equal(file[27] | (file[28] << 8) | (file[29] << 16), 16, 'canvas height minus one');
  assert.equal(tag(file, 30), 'ALPH');
  assert.equal(new DataView(file.buffer).getUint32(4, true), file.length - 8);
  assert.equal(file.length % 2, 0);
});

test('the input pixels are not modified', () => {
  const image = withAlpha('disc', 64, 48);
  const before = Uint8Array.from(image.data);
  encodeWebp(image);
  assert.deepEqual(image.data, before);
});
