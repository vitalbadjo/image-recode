// Metadata carried from input to output, checked by tools that share no code
// with this library: Pillow reads the results, webpmux and Pillow write some
// of the inputs.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { crc32 } from 'node:zlib';
import { transferMetadata } from '../../src/metadata/index.ts';
import { encodeWebp } from '../../src/webp/encode.ts';
import { decodeRgbaWithLibwebp, hasLibwebp } from '../codec/reference.ts';
import { makeImage } from '../fixtures/synthetic.ts';
import { MAKER_NOTE, sampleExif, sampleXmp } from '../fixtures/tiff.js';
import { hasPillow, hasWebpmux, inspect, pil, type Inspection } from './tools.ts';

const skip =
  hasPillow() && hasWebpmux() && hasLibwebp() ? false : 'Pillow, webpmux or the libwebp tools are not installed';

const WIDTH = 48;
const HEIGHT = 36;
const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));
const contains = (bytes: Uint8Array, text: string): boolean => Buffer.from(bytes).includes(text, 0, 'latin1');
const concat = (...parts: Uint8Array[]): Uint8Array => Buffer.concat(parts);

/** Put EXIF and XMP into a plain JPEG by hand. */
function jpegWith(jpeg: Uint8Array, exif?: Uint8Array, xmp?: Uint8Array): Uint8Array {
  const segment = (payload: Uint8Array): Uint8Array =>
    concat(Uint8Array.of(0xff, 0xe1, (payload.length + 2) >> 8, (payload.length + 2) & 255), payload);
  const parts = [jpeg.subarray(0, 2)];
  if (exif) parts.push(segment(concat(ascii('Exif\0\0'), exif)));
  if (xmp) parts.push(segment(concat(ascii('http://ns.adobe.com/xap/1.0/\0'), xmp)));
  return concat(...parts, jpeg.subarray(2));
}

/** Put EXIF and XMP into a plain PNG by hand (at the end, before IEND). */
function pngWith(png: Uint8Array, exif?: Uint8Array, xmp?: Uint8Array): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const body = concat(ascii(type), data);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    out.set(body, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const parts = [png.subarray(0, png.length - 12)];
  if (exif) parts.push(chunk('eXIf', exif));
  if (xmp) parts.push(chunk('iTXt', concat(ascii('XML:com.adobe.xmp\0\0\0\0\0'), xmp)));
  return concat(...parts, png.subarray(png.length - 12));
}

let dir = '';
const plain = new Map<string, Uint8Array>();
const sources = new Map<string, Uint8Array>();
interface Case {
  name: string;
  source: string;
  output: string;
  gps: boolean;
  bytes: Uint8Array;
  warnings: string[];
  seen: Inspection;
}
const cases: Case[] = [];

before(() => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), 'image-recode-meta-'));
  const path = (name: string): string => join(dir, name);
  const read = (name: string): Uint8Array => new Uint8Array(readFileSync(path(name)));

  // Encoded images without metadata, standing in for what the encoders return.
  pil('make', path('plain.jpg'), String(WIDTH), String(HEIGHT));
  pil('make', path('plain.png'), String(WIDTH), String(HEIGHT));
  pil('make', path('alpha.png'), String(WIDTH), String(HEIGHT));
  execFileSync('cwebp', ['-quiet', path('plain.png'), '-o', path('lossy.webp')]);
  execFileSync('cwebp', ['-quiet', path('alpha.png'), '-o', path('lossy-alpha.webp')]);
  execFileSync('cwebp', ['-quiet', '-lossless', path('alpha.png'), '-o', path('lossless-alpha.webp')]);
  for (const name of ['plain.jpg', 'plain.png', 'alpha.png', 'lossy.webp', 'lossy-alpha.webp', 'lossless-alpha.webp']) {
    plain.set(name, read(name));
  }
  const image = makeImage('scene', WIDTH, HEIGHT);
  plain.set('own.webp', encodeWebp(image));
  for (let i = 3; i < image.data.length; i += 4) image.data[i] = (i * 7) & 255;
  plain.set('own-alpha.webp', encodeWebp(image));

  // Inputs with EXIF and XMP, in both byte orders, in each container.
  const xmp = sampleXmp();
  writeFileSync(path('xmp.bin'), xmp);
  for (const little of [true, false]) {
    const order = little ? 'II' : 'MM';
    const exif = sampleExif({ little });
    writeFileSync(path(`exif-${order}.bin`), exif);
    sources.set(`jpeg-${order}`, jpegWith(read('plain.jpg'), exif, xmp));
    sources.set(`png-${order}`, pngWith(read('plain.png'), exif, xmp));
    execFileSync('webpmux', ['-set', 'exif', path(`exif-${order}.bin`), path('lossy.webp'), '-o', path('t.webp')], { stdio: 'pipe' });
    execFileSync('webpmux', ['-set', 'xmp', path('xmp.bin'), path('t.webp'), '-o', path(`src-${order}.webp`)], { stdio: 'pipe' });
    sources.set(`webp-${order}`, read(`src-${order}.webp`));
  }

  for (const [source, input] of sources) {
    for (const [output, encoded] of plain) {
      for (const gps of [false, true]) {
        const { bytes, warnings } = transferMetadata(input, encoded, { gps, width: WIDTH, height: HEIGHT });
        const name = `${source}__${gps ? 'gps' : 'keep'}__${output}`;
        writeFileSync(path(name), bytes);
        cases.push({ name, source, output, gps, bytes, warnings, seen: {} as Inspection });
      }
    }
  }
  const seen = inspect(cases.map((c) => path(c.name)));
  cases.forEach((c, i) => (c.seen = seen[i]));
});

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('every result is still a valid image of the same format and size', { skip }, () => {
  assert.equal(cases.length, 6 * 8 * 2);
  for (const c of cases) {
    assert.equal(c.seen.error, undefined, `${c.name}: ${c.seen.error}`);
    const expected = c.output.endsWith('.jpg') ? 'JPEG' : c.output.endsWith('.png') ? 'PNG' : 'WEBP';
    assert.equal(c.seen.format, expected, c.name);
    assert.deepEqual(c.seen.size, [WIDTH, HEIGHT], c.name);
    assert.deepEqual(c.warnings, [], c.name);
  }
});

test('WebP results decode to exactly the same pixels as before', { skip }, () => {
  for (const c of cases.filter((c) => c.output.endsWith('.webp') && c.source === 'jpeg-II')) {
    const original = plain.get(c.output);
    assert.ok(original);
    assert.deepEqual(decodeRgbaWithLibwebp(c.bytes).rgba, decodeRgbaWithLibwebp(original).rgba, c.name);
    assert.equal(c.seen.mode, c.output.includes('alpha') ? 'RGBA' : 'RGB', `${c.name}: transparency flag`);
  }
});

test('camera data is kept, in the byte order of the input', { skip }, () => {
  for (const c of cases) {
    assert.equal(c.seen.ifd0['271'], 'TestCam', `${c.name}: Make`);
    assert.equal(c.seen.ifd0['272'], 'Model T', `${c.name}: Model`);
    assert.equal(c.seen.exif['36867'], '2024:05:06 07:08:09', `${c.name}: DateTimeOriginal`);
    assert.equal(c.seen.exif['33434'], '0.008', `${c.name}: ExposureTime`);
    assert.equal(c.seen.byteOrder, c.source.slice(-2), `${c.name}: byte order`);
    assert.ok(contains(c.bytes, 'R98'), `${c.name}: interoperability directory`);
    assert.match(c.seen.xmp ?? '', /xmp:CreatorTool="FixtureTool 2"/, `${c.name}: XMP`);
    assert.match(c.seen.xmp ?? '', /Ann Author/, `${c.name}: XMP`);
  }
});

test('orientation is reset and sizes are corrected, in EXIF and in XMP', { skip }, () => {
  for (const c of cases) {
    assert.equal(c.seen.ifd0['274'], '1', `${c.name}: EXIF Orientation`);
    assert.equal(c.seen.exif['40962'], String(WIDTH), `${c.name}: PixelXDimension`);
    assert.equal(c.seen.exif['40963'], String(HEIGHT), `${c.name}: PixelYDimension`);
    assert.equal(c.seen.exif['40961'], '1', `${c.name}: ColorSpace`);
    assert.match(c.seen.xmp ?? '', /tiff:Orientation="1"/, c.name);
    assert.match(c.seen.xmp ?? '', new RegExp(`tiff:ImageWidth="${WIDTH}"`), c.name);
    assert.match(c.seen.xmp ?? '', new RegExp(`<exif:PixelXDimension>${WIDTH}</exif:PixelXDimension>`), c.name);
  }
});

test('the thumbnail and MakerNote never survive', { skip }, () => {
  for (const c of cases) {
    assert.equal(c.seen.exif['37500'], undefined, `${c.name}: MakerNote tag`);
    assert.ok(!contains(c.bytes, MAKER_NOTE), `${c.name}: MakerNote bytes`);
    assert.ok(!contains(c.bytes, 'THUMBNAIL-PIXELS'), `${c.name}: EXIF thumbnail`);
    assert.ok(!contains(c.bytes, 'xmp:Thumbnails'), `${c.name}: XMP thumbnail`);
    assert.ok(!contains(c.bytes, ' '.repeat(100)), `${c.name}: XMP padding`);
  }
});

test("'keep' removes the place from EXIF and from XMP", { skip }, () => {
  for (const c of cases.filter((c) => !c.gps)) {
    assert.deepEqual(c.seen.gps, {}, `${c.name}: GPS directory`);
    assert.equal(c.seen.ifd0['34853'], undefined, `${c.name}: GPS pointer`);
    for (const secret of ['GPS', '44,49.2056N', '20,27.7201E', '117/1', 'Testville', 'photoshop:City']) {
      assert.ok(!contains(c.bytes, secret), `${c.name}: "${secret}" is still in the file`);
    }
  }
});

test("'keep-with-gps' keeps the place in EXIF and in XMP", { skip }, () => {
  for (const c of cases.filter((c) => c.gps)) {
    assert.equal(c.seen.gps['1'], 'N', c.name);
    assert.equal(c.seen.gps['2'], '(44.0, 49.0, 12.34)', c.name);
    assert.equal(c.seen.gps['3'], 'E', c.name);
    assert.equal(c.seen.gps['4'], '(20.0, 27.0, 43.21)', c.name);
    assert.match(c.seen.xmp ?? '', /exif:GPSLatitude="44,49.2056N"/, c.name);
    assert.match(c.seen.xmp ?? '', /<exif:GPSLongitude>20,27.7201E<\/exif:GPSLongitude>/, c.name);
    assert.match(c.seen.xmp ?? '', /photoshop:City="Testville"/, c.name);
  }
});

test('webpmux reads the same EXIF and XMP out of WebP results', { skip }, () => {
  for (const c of cases.filter((c) => c.output.endsWith('.webp') && c.source === 'png-MM')) {
    const file = join(dir, c.name);
    execFileSync('webpmux', ['-get', 'exif', file, '-o', join(dir, 'got.exif')], { stdio: 'pipe' });
    execFileSync('webpmux', ['-get', 'xmp', file, '-o', join(dir, 'got.xmp')], { stdio: 'pipe' });
    assert.equal(readFileSync(join(dir, 'got.exif')).length, c.seen.exifBytes, c.name);
    assert.equal(readFileSync(join(dir, 'got.xmp')).toString(), c.seen.xmp, c.name);
    const info = execFileSync('webpinfo', [file], { stdio: 'pipe' }).toString();
    assert.match(info, /No error detected/, c.name);
  }
});

test('inputs written by Pillow: EXIF with GPS in JPEG, PNG and WebP', { skip }, () => {
  const names: string[] = [];
  for (const ext of ['jpg', 'png', 'webp']) {
    pil('make-exif', join(dir, `pillow.${ext}`), '40', '30');
    const input = new Uint8Array(readFileSync(join(dir, `pillow.${ext}`)));
    for (const gps of [false, true]) {
      const encoded = plain.get(ext === 'webp' ? 'own.webp' : `plain.${ext}`);
      assert.ok(encoded);
      const { bytes, warnings } = transferMetadata(input, encoded, { gps, width: WIDTH, height: HEIGHT });
      assert.deepEqual(warnings, []);
      names.push(join(dir, `pillow-${gps ? 'gps' : 'keep'}.${ext}`));
      writeFileSync(names[names.length - 1], bytes);
    }
  }
  inspect(names).forEach((seen, i) => {
    assert.equal(seen.error, undefined, names[i]);
    assert.equal(seen.ifd0['271'], 'PillowCam', names[i]);
    assert.equal(seen.ifd0['274'], '1', names[i]);
    if (i % 2 === 0) assert.deepEqual(seen.gps, {}, names[i]);
    else assert.equal(seen.gps['2'], '(33.0, 51.0, 54.5)', names[i]);
  });
});

test('inputs written by Pillow: XMP in PNG and WebP', { skip }, () => {
  const names: string[] = [];
  for (const ext of ['png', 'webp']) {
    pil('make-xmp', join(dir, `pillow-xmp.${ext}`), '40', '30', join(dir, 'xmp.bin'));
    const input = new Uint8Array(readFileSync(join(dir, `pillow-xmp.${ext}`)));
    const encoded = plain.get('plain.jpg');
    assert.ok(encoded);
    const { bytes, warnings } = transferMetadata(input, encoded, { gps: false, width: WIDTH, height: HEIGHT });
    assert.deepEqual(warnings, []);
    names.push(join(dir, `pillow-xmp-out-${ext}.jpg`));
    writeFileSync(names[names.length - 1], bytes);
  }
  for (const seen of inspect(names)) {
    assert.match(seen.xmp ?? '', /FixtureTool 2/);
    assert.match(seen.xmp ?? '', /tiff:Orientation="1"/);
    assert.doesNotMatch(seen.xmp ?? '', /GPS|Testville/);
  }
});
