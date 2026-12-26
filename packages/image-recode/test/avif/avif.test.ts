// The AVIF encoder (src/avif): the file around the picture, and, where dav1d
// is installed, that a decoder shows exactly the picture the encoder
// reconstructed. Chrome and Safari are checked on test/browser/manual.html.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { parseHeif } from '../../src/heif/boxes.ts';
import { type Av1Module, encodeAvif, instantiate } from '../../src/avif/encode.ts';
import { makeImage } from '../fixtures/synthetic.ts';

const dav1d = ((): string | undefined => {
  try {
    execFileSync('dav1d', ['--version'], { stdio: 'ignore' });
    return 'dav1d';
  } catch {
    return undefined;
  }
})();
const scratch = mkdtempSync(join(tmpdir(), 'avif-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** The planes dav1d decodes from the item data of the file. */
function decodeWithDav1d(file: Uint8Array): Uint8Array {
  const heif = parseHeif(file);
  const obus = heif.data(heif.primary);
  const input = join(scratch, 'in.obu');
  const output = join(scratch, 'out.yuv');
  // The Section 5 reader of dav1d wants a temporal unit to start with a temporal delimiter.
  writeFileSync(input, Buffer.concat([Buffer.from([0x12, 0]), obus]));
  execFileSync(dav1d!, ['-q', '-i', input, '--demuxer', 'section5', '--muxer', 'yuv', '-o', output]);
  return readFileSync(output);
}

/** Where the decoded planes differ from the encoder's reconstruction. */
function differences(av1: Av1Module, yuv: Uint8Array, width: number, height: number): number {
  let offset = 0;
  let count = 0;
  for (let plane = 0; plane < 3; plane++) {
    const w = plane ? (width + 1) >> 1 : width;
    const h = plane ? (height + 1) >> 1 : height;
    const stride = av1.planeStride(plane);
    const recon = new Uint8Array(av1.memory.buffer, av1.plane(plane), stride * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) count += Number(yuv[offset + y * w + x] !== recon[y * stride + x]);
    offset += w * h;
  }
  assert.equal(offset, yuv.length, 'plane sizes');
  return count;
}

test('an AVIF file: one av01 item with its properties, the brands, the data in mdat', async () => {
  const image = makeImage('scene', 100, 60);
  const file = await encodeAvif(image, { quality: 75 });
  const heif = parseHeif(file);
  assert.deepEqual(heif.brands, ['avif', 'avif', 'mif1', 'miaf', 'MA1B']);
  assert.equal(heif.items.get(heif.primary)?.type, 'av01');
  const kinds = heif.properties(heif.primary).map((p) => p.type);
  assert.deepEqual(kinds, ['ispe', 'av1C', 'pixi', 'colr']);
  const obus = heif.data(heif.primary);
  assert.equal(obus[0], 0x0a, 'a sequence header OBU comes first');
  assert.equal(obus[2 + obus[1]!], 0x32, 'then the frame OBU');
});

test('the decoder shows exactly the reconstruction: 1x1, odd sizes, several tiles, every quality', { skip: !dav1d && 'dav1d is not installed' }, async () => {
  const cases: [number, number, number][] = [
    [1, 1, 50],
    [2, 2, 100],
    [13, 7, 0],
    [9, 33, 90],
    [257, 129, 60],
    [5000, 70, 30], // two tile columns
    [64, 4200, 80], // a tall picture
  ];
  for (const [width, height, quality] of cases) {
    const av1 = await instantiate();
    const file = await encodeAvif(makeImage('scene', width, height, width + height), { quality }, av1);
    assert.equal(differences(av1, decodeWithDav1d(file), width, height), 0, `${width}x${height} at ${quality}`);
  }
  // The quantizer index at its ends: the largest coefficients (Exp-Golomb) and the coarsest steps.
  for (const qindex of [1, 255]) {
    const av1 = await instantiate();
    const file = await encodeAvif(makeImage('noise', 80, 48), { quality: 0, qindex }, av1);
    assert.equal(differences(av1, decodeWithDav1d(file), 80, 48), 0, `qindex ${qindex}`);
  }
});

test('larger files for higher quality, and a flat picture is tiny', async () => {
  const image = makeImage('scene', 256, 256);
  const sizes = await Promise.all([20, 50, 80, 95].map(async (quality) => (await encodeAvif(image, { quality })).length));
  for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i]! > sizes[i - 1]!, `sizes ${sizes.join(', ')}`);
  const flat = await encodeAvif(makeImage('flat', 512, 512), { quality: 80 });
  assert.ok(flat.length < 1500, `flat: ${flat.length} bytes`);
});

test('the quality scale: the ends, the measured points, never rising', async () => {
  const { qindexFor } = await import('../../src/avif/encode.ts');
  assert.deepEqual([0, 50, 80, 90, 100].map(qindexFor), [255, 134, 100, 59, 1]);
  for (let q = 1; q <= 100; q++) assert.ok(qindexFor(q) <= qindexFor(q - 1), `quality ${q}`);
  assert.equal(qindexFor(-5), 255);
  assert.equal(qindexFor(120), 1);
});
