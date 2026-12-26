// Damaged, odd and oversized metadata must never cost the user the image:
// the conversion succeeds, the unreadable part is dropped and reported.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readBlocks, writeBlocks } from '../../../edit-metadata/src/image/container.ts';
import { rewriteExif } from '../../src/metadata/exif.ts';
import { transferMetadata } from '../../src/metadata/index.ts';
import { rewriteXmp } from '../../src/metadata/xmp.ts';
import { encodeWebp } from '../../src/webp/encode.ts';
import { makeImage } from '../fixtures/synthetic.ts';
import { buildTiff, sampleExif, sampleXmp } from '../fixtures/tiff.js';
import { hasPillow, inspect, pil } from './tools.ts';

const skip = hasPillow() ? false : 'Pillow is not installed';
const size = { width: 20, height: 10 };
const webp = encodeWebp(makeImage('scene', 20, 10));
/** A WebP input that carries the given EXIF and XMP. */
const input = (exif?: Uint8Array, xmp?: Uint8Array): Uint8Array => writeBlocks(webp, 'webp', { exif, xmp });
const transfer = (source: Uint8Array, gps = false) => transferMetadata(source, webp, { gps, ...size });

test('EXIF that cannot be read is dropped with a warning', () => {
  const good = sampleExif();
  const broken: [string, Uint8Array][] = [
    ['empty', new Uint8Array(0)],
    ['too short', good.subarray(0, 10)],
    ['wrong byte order mark', Uint8Array.from(good, (b, i) => (i < 2 ? 0x58 : b))],
    ['wrong magic number', Uint8Array.from(good, (b, i) => (i === 2 ? 43 : b))],
    ['directory offset past the end', Uint8Array.from(good, (b, i) => (i === 4 ? 0xff : i === 5 ? 0xff : b))],
    ['directory offset inside the header', Uint8Array.from(good, (b, i) => (i === 4 ? 2 : b))],
    ['entry count larger than the file', Uint8Array.from(good, (b, i) => (i === 8 ? 0xff : i === 9 ? 0x7f : b))],
    ['random bytes', Uint8Array.from({ length: 300 }, (_, i) => (i * 131 + 7) & 255)],
  ];
  for (const [name, exif] of broken) {
    assert.equal(rewriteExif(exif, { gps: true, ...size }), null, name);
    const { bytes, warnings } = transfer(input(exif, sampleXmp()));
    assert.deepEqual(warnings, ['exif-invalid'], name);
    const blocks = readBlocks(bytes);
    assert.equal(blocks?.exif, undefined, `${name}: no EXIF in the result`);
    assert.ok(blocks?.xmp, `${name}: XMP is still carried over`);
  }
});

test('a truncated EXIF block keeps what can still be read', () => {
  const good = sampleExif({ little: false });
  // Cut in the middle: the main directory is intact, later values are gone.
  const cut = good.subarray(0, 120);
  const result = rewriteExif(cut, { gps: true, ...size });
  assert.ok(result && result.length > 0);
  assert.ok(Buffer.from(result).includes('TestCam'));
  assert.deepEqual(transfer(input(cut)).warnings, []);
});

test('directories that point at themselves or at each other do not loop', () => {
  // The Exif pointer of the main directory points back at the main directory.
  const loop = buildTiff({ ifd0: [[0x010f, 2, 'LoopCam'], [0x8769, 4, [8]], [0x8825, 4, [8]]] });
  const result = rewriteExif(loop, { gps: true, ...size });
  assert.ok(result);
  assert.ok(result.length < 400, `result is ${result.length} bytes`);
});

test('unknown field types and absurd counts are skipped, the rest is kept', () => {
  const tiff = buildTiff({ ifd0: [[0x010f, 2, 'OddCam'], [0x0112, 3, [8]], [0x9999, 1, [1, 2, 3, 4]]] });
  const view = new DataView(tiff.buffer);
  // Third entry (tag 0x9999, sorted last): give it type 99 and a huge count.
  const at = 8 + 2 + 2 * 12;
  view.setUint16(at + 2, 99, true);
  view.setUint32(at + 4, 0xffffffff, true);
  const result = rewriteExif(tiff, { gps: false, ...size });
  assert.ok(result);
  assert.ok(Buffer.from(result).includes('OddCam'));
  assert.equal(new DataView(result.buffer).getUint16(8, true), 2, 'two entries left');
});

test('ten thousand damaged EXIF blocks: never a crash, never an invalid file', { skip }, () => {
  let seed = 99;
  const rnd = (n: number): number => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) % n;
  const dir = mkdtempSync(join(tmpdir(), 'image-recode-fuzz-'));
  try {
    const kept: string[] = [];
    for (let round = 0; round < 10000; round++) {
      const exif = sampleExif({ little: round % 2 === 0 });
      const flips = 1 + rnd(6);
      for (let i = 0; i < flips; i++) exif[rnd(exif.length)] = rnd(256);
      const damaged = rnd(4) === 0 ? exif.subarray(0, rnd(exif.length)) : exif;
      const { bytes, warnings } = transfer(input(damaged), round % 3 === 0);
      for (const warning of warnings) assert.equal(warning, 'exif-invalid');
      if (round % 100 === 0) {
        kept.push(join(dir, `fuzz-${round}.webp`));
        writeFileSync(kept[kept.length - 1], bytes);
      }
    }
    // Pillow must be able to open the results and walk their EXIF.
    for (const seen of inspect(kept)) assert.equal(seen.error, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('XMP that is not UTF-8 XMP is dropped with a warning', () => {
  const utf16 = new Uint8Array(Buffer.from('<x:xmpmeta xmlns:x="adobe:ns:meta/"></x:xmpmeta>', 'utf16le'));
  const cases: [string, Uint8Array][] = [
    ['UTF-16', Uint8Array.of(0xff, 0xfe, ...utf16)],
    ['invalid UTF-8', Uint8Array.of(0x3c, 0x78, 0xc3, 0x28, 0x3e)],
    ['not XMP', new TextEncoder().encode('<html><body>hello</body></html>')],
  ];
  for (const [name, xmp] of cases) {
    assert.equal(rewriteXmp(xmp, { gps: true, ...size }), null, name);
    const { bytes, warnings } = transfer(input(sampleExif(), xmp));
    assert.deepEqual(warnings, ['xmp-invalid'], name);
    assert.ok(readBlocks(bytes)?.exif, `${name}: EXIF is still carried over`);
    assert.equal(readBlocks(bytes)?.xmp, undefined, name);
  }
});

test('blocks too large for a JPEG segment are left out of JPEG only', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'image-recode-big-'));
  try {
    pil('make', join(dir, 'plain.jpg'), '20', '10');
    const jpeg = new Uint8Array(readFileSync(join(dir, 'plain.jpg')));
    const bigXmp = new TextEncoder().encode(
      `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description note="${'n'.repeat(70000)}"/></rdf:RDF></x:xmpmeta>`,
    );
    const bigExif = buildTiff({ ifd0: [[0x010f, 2, 'BigCam'], [0x9286, 7, new Uint8Array(70000).fill(65)]] });
    const source = input(bigExif, bigXmp);

    const toJpeg = transferMetadata(source, jpeg, { gps: false, ...size });
    assert.deepEqual(toJpeg.warnings, ['exif-too-large', 'xmp-too-large']);
    assert.deepEqual(toJpeg.bytes, jpeg, 'the JPEG is returned as encoded');

    const toWebp = transfer(source);
    assert.deepEqual(toWebp.warnings, []);
    assert.equal(readBlocks(toWebp.bytes)?.xmp?.length, bigXmp.length);

    // Just under the limit still fits.
    const fits = new TextEncoder().encode(`<x:xmpmeta xmlns:x="adobe:ns:meta/">${'n'.repeat(65400)}</x:xmpmeta>`);
    const edge = transferMetadata(input(undefined, fits), jpeg, { gps: false, ...size });
    assert.deepEqual(edge.warnings, []);
    writeFileSync(join(dir, 'edge.jpg'), edge.bytes);
    const [seen] = inspect([join(dir, 'edge.jpg')]);
    assert.equal(seen.error, undefined);
    assert.equal(seen.xmp?.length, fits.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inputs without metadata give the encoded image back untouched', () => {
  const { bytes, warnings } = transfer(webp);
  assert.deepEqual(warnings, []);
  assert.equal(bytes, webp);
});

test('inputs that are not JPEG, PNG or WebP are reported', () => {
  const gif = new TextEncoder().encode('GIF89a\x01\x00\x01\x00\x00\x00\x00;');
  const { bytes, warnings } = transfer(gif);
  assert.deepEqual(warnings, ['metadata-source-unsupported']);
  assert.equal(bytes, webp);
});

test('truncated and garbled container files do not crash the reader', () => {
  const full = input(sampleExif(), sampleXmp());
  for (let cut = 0; cut < full.length; cut += 7) {
    assert.doesNotThrow(() => transfer(full.subarray(0, cut)), `cut at ${cut}`);
  }
  const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xff, 0xff, 0xff, 1, 2, 3, 4, 5, 6, 7, 8);
  assert.deepEqual(transfer(png).warnings, []);
  const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0x45, 0x78, 0x69, 0x66, 0, 0);
  assert.deepEqual(transfer(jpeg).warnings, []);
});

test('the EXIF rebuild is stable: running it twice changes nothing', () => {
  for (const little of [true, false]) {
    const once = rewriteExif(sampleExif({ little }), { gps: true, ...size });
    assert.ok(once);
    assert.deepEqual(rewriteExif(once, { gps: true, ...size }), once);
    assert.equal(once[0], little ? 0x49 : 0x4d);
  }
});

test('EXIF with nothing left to keep is not written at all', () => {
  const onlyGps = buildTiff({ ifd0: [[0x8825, 4, { ifd: [[0x0001, 2, 'N']] }]] });
  assert.equal(rewriteExif(onlyGps, { gps: false, ...size })?.length, 0);
  const { bytes, warnings } = transfer(input(onlyGps));
  assert.deepEqual(warnings, []);
  assert.equal(bytes, webp);
});
