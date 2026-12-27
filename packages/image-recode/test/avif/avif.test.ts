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
import { type Av1Module, type RawImage, drawn, encodeAvif, instantiate } from '../../src/avif/encode.ts';
import { makeImage } from '../fixtures/synthetic.ts';
import { blurred, dark, enlarged, smoothPhoto, throughJpeg } from '../fixtures/variants.ts';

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

/**
 * The planes dav1d decodes from the item data of the file; without its filters unless asked, since the
 * encoder's reconstruction is the picture before the deblocking and CDEF that the header asks the decoder for.
 */
function decodeWithDav1d(file: Uint8Array, filters = false): Uint8Array {
  const heif = parseHeif(file);
  const obus = heif.data(heif.primary);
  const input = join(scratch, 'in.obu');
  const output = join(scratch, 'out.yuv');
  // The Section 5 reader of dav1d wants a temporal unit to start with a temporal delimiter.
  writeFileSync(input, Buffer.concat([Buffer.from([0x12, 0]), obus]));
  execFileSync(dav1d!, ['-q', '-i', input, '--demuxer', 'section5', '--inloopfilters', filters ? 'all' : 'none', '--muxer', 'yuv', '-o', output]);
  return readFileSync(output);
}

/** The tools of before the screen ones, and colour at half size: what a photo gets. */
const PHOTO = { tools: 0, chroma: '4:2:0' } as const;

/** Where the decoded planes differ from the encoder's reconstruction; colour at half size (sub 1) or full (0). */
function differences(av1: Av1Module, yuv: Uint8Array, width: number, height: number, sub = 1): number {
  let offset = 0;
  let count = 0;
  for (let plane = 0; plane < 3; plane++) {
    const w = plane ? (width + sub) >> sub : width;
    const h = plane ? (height + sub) >> sub : height;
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
    [33, 31, 70], // blocks of 32 cannot fit: the edge forces the split
    [100, 100, 100],
  ];
  for (const [width, height, quality] of cases) {
    const av1 = await instantiate();
    const file = await encodeAvif(makeImage('scene', width, height, width + height), { quality }, av1);
    assert.equal(differences(av1, decodeWithDav1d(file), width, height), 0, `${width}x${height} at ${quality}`);
  }
  // The quantizer index at its ends: the largest coefficients (Exp-Golomb) and the coarsest steps.
  for (const qindex of [1, 40, 120, 255]) {
    const av1 = await instantiate();
    const file = await encodeAvif(makeImage('noise', 200, 136), { quality: 0, qindex }, av1);
    assert.equal(differences(av1, decodeWithDav1d(file), 200, 136), 0, `qindex ${qindex}`);
  }
});

test('blocks of every size: large ones where the picture is smooth, small ones at detail', async () => {
  // Smooth on the left; on the right a flat field with one small bright square in the corner of every 32x32 area.
  const image = makeImage('gradient', 256, 128);
  for (let y = 0; y < 128; y++) for (let x = 160; x < 256; x++) for (let c = 0; c < 3; c++) image.data[(y * 256 + x) * 4 + c] = x % 32 < 3 && y % 32 < 3 ? 255 : 40;
  const av1 = await instantiate();
  await encodeAvif(image, { quality: 60, ...PHOTO }, av1);
  const cells = [1, 2, 3].map((size) => av1.blocks(size));
  assert.equal(cells[0]! + cells[1]! + cells[2]!, (256 / 8) * (128 / 8), 'every 8x8 cell belongs to one block');
  for (const count of cells) assert.ok(count > 0, `cells in blocks of 8, 16, 32: ${cells.join(', ')}`);
  // A smooth picture takes the largest blocks almost everywhere.
  const smooth = await instantiate();
  await encodeAvif(makeImage('gradient', 256, 128), { quality: 60 }, smooth);
  assert.ok(smooth.blocks(3) >= 0.9 * 512, `${smooth.blocks(3)} of 512 cells in blocks of 32`);
});

/** Stripes at a slant in two colours, a smooth ramp under them, and a band where only the brightness changes. */
function slanted(width: number, height: number): RawImage {
  const image = makeImage('gradient', width, height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      if (y < height / 3) {
        // Each 64 columns another slope, so that several directions and angles win.
        const slope = [0.2, 0.6, 1, 1.7, 4, -0.5, -1, -3][(x >> 6) & 7]!;
        const on = Math.floor((x + slope * y) / 12) % 2 === 0;
        image.data.set(on ? [230, 180, 40] : [30, 60, 150], at);
      } else if (y < (2 * height) / 3) {
        // One hue at changing brightness: the colour planes follow the luma.
        const v = 0.3 + 0.7 * Math.abs(Math.sin(x / 9) * Math.cos(y / 7));
        image.data.set([200 * v, 90 * v, 40 * v], at);
      }
    }
  return image;
}

test('every kind of prediction and transform is chosen somewhere, and the decoder agrees', async () => {
  for (const [width, height, quality] of [
    [512, 192, 80],
    [509, 191, 40], // the same past the last whole block
    [4160, 96, 60], // across the edge between two tiles
  ] as const) {
    const av1 = await instantiate();
    const file = await encodeAvif(slanted(width, height), { quality, ...PHOTO }, av1);
    const kinds = [0, 1, 2, 3, 4, 5, 6, 7].map((kind) => av1.count(kind));
    const named = `DC ${kinds[0]}, directional ${kinds[1]}, smooth or Paeth ${kinds[2]}; chroma from luma ${kinds[3]}, other chroma ${kinds[4]}; ADST ${kinds[6]}, DCT ${kinds[7]}`;
    for (const kind of [0, 1, 2, 3, 4, 6, 7]) assert.ok(kinds[kind]! > 0, named);
    assert.equal(kinds[0]! + kinds[1]! + kinds[2]!, kinds[3]! + kinds[4]!, 'a luma and a chroma mode for every block');
    if (dav1d) assert.equal(differences(av1, decodeWithDav1d(file), width, height), 0, `${width}x${height} at ${quality}`);
  }
});

test('a screenshot is told from a photo: the screen tools and full colour for one, the old way for the other', async () => {
  for (const [kind, width, height] of [['scene', 640, 400], ['noise', 97, 65], ['gradient', 256, 128]] as const) {
    const image = makeImage(kind, width, height);
    assert.equal(drawn(image.data, width, height), false, kind);
    const av1 = await instantiate();
    const auto = await encodeAvif(image, { quality: 60 }, av1);
    assert.deepEqual([8, 9, 10].map((k) => av1.count(k)), [0, 0, 0], `${kind}: no palette, copy or identity`);
    assert.deepEqual(auto, await encodeAvif(image, { quality: 60, ...PHOTO }), `${kind}: the bytes of before`);
  }
  const screen = makeImage('screen', 640, 400);
  assert.ok(drawn(screen.data, 640, 400));
  const file = parseHeif(await encodeAvif(screen, { quality: 60 }));
  assert.ok(file.brands.includes('MA1A') && !file.brands.includes('MA1B'), 'the advanced profile brand: 4:4:4');
  const av1C = file.properties(file.primary).find((p) => p.type === 'av1C')!.data;
  assert.deepEqual([av1C[1]! >> 5, av1C[2]! & 0b1100], [1, 0], 'av1C: profile 1, no subsampling');
  const half = parseHeif(await encodeAvif(screen, { quality: 60, chroma: '4:2:0' }));
  assert.ok(half.brands.includes('MA1B'), 'chroma 4:2:0 asked for: profile 0');
});

test('dark, soft and re-saved photos are photos; enlarged and re-saved screenshots are screenshots', () => {
  // 0.3.0 took a photo for a drawing when 30% of its blocks had at most 8 colours, as smooth, dark and
  // JPEG-saved photos do; in the drawing mode such a photo came out up to 42% larger at equal SSIM.
  const photo = smoothPhoto(480, 320);
  const screen = makeImage('screen', 480, 320);
  const photos = {
    photo,
    dark: dark(photo),
    blurred: blurred(photo),
    'JPEG 50': throughJpeg(photo, 50),
    'JPEG 75': throughJpeg(photo, 75),
    'JPEG 90': throughJpeg(photo, 90),
    'dark, JPEG 75': throughJpeg(dark(photo), 75),
    'blurred, JPEG 75': throughJpeg(blurred(photo), 75),
    'grain (scene)': makeImage('scene', 480, 320),
  };
  const screens = {
    screen,
    'enlarged 1.5 times': enlarged(screen, 1.5, true),
    'enlarged twice': enlarged(screen, 2, false),
    'JPEG 50': throughJpeg(screen, 50),
    'JPEG 75': throughJpeg(screen, 75),
    'JPEG 90': throughJpeg(screen, 90),
    'enlarged 1.5 times, JPEG 75': throughJpeg(enlarged(screen, 1.5, true), 75),
  };
  for (const [name, image] of Object.entries(photos)) assert.equal(drawn(image.data, image.width, image.height), false, `photo, ${name}`);
  for (const [name, image] of Object.entries(screens)) assert.equal(drawn(image.data, image.width, image.height), true, `screenshot, ${name}`);
});

test('screenshots: palettes, copies of earlier blocks, identity transforms, and the decoder agrees', { skip: !dav1d && 'dav1d is not installed' }, async () => {
  for (const [width, height, quality, chroma] of [
    [640, 400, 80, undefined],
    [509, 191, 40, undefined], // past the last whole block
    [4160, 96, 60, undefined], // across the edge between two tiles: no copy from the other tile
    [640, 400, 95, '4:2:0'], // copies at half a sample in the colour planes
    [333, 250, 20, '4:2:0'],
  ] as const) {
    const av1 = await instantiate();
    const file = await encodeAvif(makeImage('screen', width, height), { quality, chroma }, av1);
    const named = `${width}x${height} at ${quality} ${chroma ?? '4:4:4'}: palette ${av1.count(8)}, copies ${av1.count(9)}, identity ${av1.count(10)}`;
    for (const kind of [8, 9]) assert.ok(av1.count(kind) > 0, named);
    assert.equal(differences(av1, decodeWithDav1d(file), width, height, chroma ? 1 : 0), 0, named);
  }
});

test('two copies side by side whose vectors are more than 2048 samples apart: the second is not written against the first', { skip: !dav1d && 'dav1d is not installed' }, async () => {
  // 0.3.0 wrote such a difference with a vector class AV1 does not have; dav1d refused the file. It took a picture
  // wider than 2048 and copies from far up and to the right, as on a 2560x1600 screenshot.
  const width = 2560, height = 512;
  const data = new Uint8Array(width * height * 4).fill(255);
  let seed = 0;
  const next = (): number => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 16) & 255;
  const patch = (x0: number, y0: number, from: number): void => {
    seed = from;
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) data.set([next(), next(), next()], ((y0 + y) * width + x0 + x) * 4);
  };
  for (let k = 0; k < 4; k++) {
    const x = 384 + k * 64;
    patch(x + 1800, 16, 10 + k); // from 1800 samples to the right, seven superblock rows up
    patch(x, 464, 10 + k);
    patch(x + 16 - 350, 16, 60 + k); // beside it, from 350 samples to the left
    patch(x + 16, 464, 60 + k);
  }
  for (const quality of [30, 60, 90]) {
    const av1 = await instantiate();
    const file = await encodeAvif({ data, width, height }, { quality, tools: 3, chroma: '4:4:4' }, av1);
    assert.ok(av1.count(9) >= 8, `quality ${quality}: ${av1.count(9)} copies`);
    assert.equal(differences(av1, decodeWithDav1d(file), width, height, 0), 0, `quality ${quality}`);
  }
});

test('photos are smoothed by the decoder, screenshots with copies are not', { skip: !dav1d && 'dav1d is not installed' }, async () => {
  for (const [kind, filtered] of [['scene', true], ['screen', false]] as const) {
    const av1 = await instantiate();
    const file = await encodeAvif(makeImage(kind, 320, 200), { quality: 50 }, av1);
    const shown = decodeWithDav1d(file, true);
    const raw = decodeWithDav1d(file);
    const changed = shown.reduce((n, v, i) => n + Number(v !== raw[i]), 0);
    if (filtered) assert.ok(changed > 1000, `${kind}: deblocking and CDEF changed ${changed} samples`);
    else assert.equal(changed, 0, `${kind}: no filter with intra block copy`);
  }
});

test('the same picture twice gives the same bytes, in one instance or two', async () => {
  const image = makeImage('scene', 200, 120, 5);
  const av1 = await instantiate();
  const first = await encodeAvif(image, { quality: 70 }, av1);
  const copy = first.slice();
  await encodeAvif(makeImage('noise', 64, 64), { quality: 30 }, av1);
  assert.deepEqual(await encodeAvif(image, { quality: 70 }, av1), copy);
  assert.deepEqual(await encodeAvif(image, { quality: 70 }), copy);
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
  assert.deepEqual([0, 50, 80, 90, 100].map(qindexFor), [255, 141, 107, 65, 1]);
  for (let q = 1; q <= 100; q++) assert.ok(qindexFor(q) <= qindexFor(q - 1), `quality ${q}`);
  assert.equal(qindexFor(-5), 255);
  assert.equal(qindexFor(120), 1);
});
