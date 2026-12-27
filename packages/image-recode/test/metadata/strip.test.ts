// Removing all metadata without re-encoding. Pillow, webpmux and dwebp look
// at every result on their own; the compressed image is compared byte for byte.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { ImageRecodeError, readMetadata, stripMetadata } from '../../src/index.ts';
import { readBlocks } from '../../../edit-metadata/src/image/container.ts';
import { editFields, readFields } from '../../src/metadata/edit.ts';
import { stripAll } from '../../src/metadata/strip.ts';
import { hasLibwebp } from '../codec/reference.ts';
import { sampleExif, sampleXmp } from '../fixtures/tiff.js';
import { hasPillow, hasWebpmux, inspect, pil } from './tools.ts';

const skip =
  hasPillow() && hasWebpmux() && hasLibwebp() ? false : 'Pillow, webpmux or the libwebp tools are not installed';

const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));
const concat = (...parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts));
const has = (bytes: Uint8Array, text: string): boolean => Buffer.from(bytes).includes(text, 0, 'utf8');
const be16 = (n: number): Uint8Array => Uint8Array.of(n >> 8, n & 255);
const be32 = (n: number): Uint8Array => Uint8Array.of(n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255);
const segment = (marker: number, payload: Uint8Array): Uint8Array =>
  concat(Uint8Array.of(0xff, marker), be16(payload.length + 2), payload);
const pngChunk = (type: string, data: Uint8Array): Uint8Array => {
  const body = concat(ascii(type), data);
  return concat(be32(data.length), body, be32(crc32(body)));
};

/** Everything a viewer needs to draw the picture, in file order. */
function picture(file: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (file[0] === 0xff) {
    let at = 2;
    while (file[at] === 0xff && file[at + 1] !== 0xda) {
      const end = at + 2 + view.getUint16(at + 2);
      const marker = file[at + 1];
      // Tables, frame header and the colour profile; no other application segment, no comment.
      if (!((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) || marker === 0xe2) parts.push(file.subarray(at, end));
      at = end;
    }
    parts.push(file.subarray(at));
  } else if (file[0] === 0x89) {
    for (let at = 8; at < file.length; ) {
      const end = at + 12 + view.getUint32(at);
      const type = String.fromCharCode(...file.subarray(at + 4, at + 8));
      if (['IHDR', 'PLTE', 'tRNS', 'iCCP', 'sRGB', 'gAMA', 'pHYs', 'IDAT', 'IEND'].includes(type)) parts.push(file.subarray(at, end));
      at = end;
    }
  } else {
    for (let at = 12; at < file.length; ) {
      const size = view.getUint32(at + 4, true);
      const type = String.fromCharCode(...file.subarray(at, at + 4));
      if (['VP8 ', 'VP8L', 'ALPH', 'ICCP'].includes(type)) parts.push(file.subarray(at, at + 8 + size));
      at += 8 + size + (size & 1);
    }
  }
  return concat(...parts);
}

/** Text that the fixtures put into metadata and that must not survive. */
const SECRETS = [
  'TestCam', 'Model T', 'MAKERNOTE', 'THUMBNAIL-PIXELS', 'fixture 1.0', '2024:05:06', 'GPS', 'Testville', 'Ann Author',
  'FixtureTool', 'xmpmeta', 'Old Iptc', 'Photoshop', '8BIM', 'jpeg comment text', 'png text value', 'png compressed text',
  'Software', 'Stray chunk payload', 'Exif\0\0II', 'Extended xmp body',
];

let dir = '';
const inputs = new Map<string, Uint8Array>();
const path = (name: string): string => join(dir, name);

before(() => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), 'image-recode-strip-'));
  const read = (name: string): Uint8Array => new Uint8Array(readFileSync(path(name)));
  for (const ext of ['jpg', 'png', 'webp']) pil('make-icc', path(`plain.${ext}`), '48', '36');
  pil('make', path('alpha.png'), '48', '36');
  execFileSync('cwebp', ['-quiet', path('alpha.png'), '-o', path('alpha.webp')]);
  execFileSync('cwebp', ['-quiet', '-lossless', path('alpha.png'), '-o', path('lossless.webp')]);
  const xmp = sampleXmp();
  writeFileSync(path('xmp.bin'), xmp);
  const iptc = concat(ascii('8BIM'), be16(0x0404), Uint8Array.of(0, 0), be32(20), Uint8Array.of(0x1c, 2, 80, 0, 15), ascii('Old Iptc Author'));
  for (const little of [true, false]) {
    for (const orientation of [6, 1]) {
      const exif = sampleExif({ little, orientation });
      const name = `${little ? 'II' : 'MM'}-${orientation}`;
      const jpeg = read('plain.jpg');
      inputs.set(
        `jpeg-${name}`,
        concat(
          jpeg.subarray(0, 2),
          segment(0xe1, concat(ascii('Exif\0\0'), exif)),
          segment(0xe1, concat(ascii('http://ns.adobe.com/xap/1.0/\0'), xmp)),
          segment(0xe1, concat(ascii('http://ns.adobe.com/xmp/extension/\0'), ascii('0123456789ABCDEF0123456789ABCDEF'), be32(17), be32(0), ascii('Extended xmp body'))),
          segment(0xed, concat(ascii('Photoshop 3.0\0'), iptc)),
          segment(0xfe, ascii('jpeg comment text')),
          segment(0xe0, concat(ascii('JFXX\0'), Uint8Array.of(0x13, 1, 1, 9, 9, 9))),
          jpeg.subarray(2),
        ),
      );
      const png = read('plain.png');
      // The header chunk is 25 bytes after the 8-byte signature.
      inputs.set(
        `png-${name}`,
        concat(
          png.subarray(0, 33),
          pngChunk('tEXt', ascii('Software\0png text value')),
          pngChunk('zTXt', concat(ascii('Comment\0\0'), deflateSync(ascii('png compressed text')))),
          pngChunk('tIME', Uint8Array.of(7, 232, 5, 6, 7, 8, 9)),
          pngChunk('eXIf', exif),
          pngChunk('iTXt', concat(ascii('XML:com.adobe.xmp\0\0\0\0\0'), xmp)),
          pngChunk('iTXt', concat(ascii('XML:com.adobe.xmp\0\x01\0\0\0'), deflateSync(xmp))),
          pngChunk('prVt', ascii('Stray chunk payload')),
          png.subarray(33),
        ),
      );
      writeFileSync(path('exif.bin'), exif);
      for (const base of ['plain', 'alpha', 'lossless']) {
        execFileSync('webpmux', ['-set', 'exif', path('exif.bin'), path(`${base}.webp`), '-o', path('w1.webp')], { stdio: 'pipe' });
        execFileSync('webpmux', ['-set', 'xmp', path('xmp.bin'), path('w1.webp'), '-o', path('w2.webp')], { stdio: 'pipe' });
        const stray = ascii('Stray chunk payload');
        const withStray = concat(read('w2.webp'), ascii('prVt'), Uint8Array.of(stray.length, 0, 0, 0), stray, new Uint8Array(stray.length & 1));
        new DataView(withStray.buffer).setUint32(4, withStray.length - 8, true);
        inputs.set(`webp-${base}-${name}`, withStray);
      }
    }
  }
});

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('everything is removed, the picture, the colour profile and the orientation stay', { skip }, () => {
  assert.equal(inputs.size, 20);
  const names: string[] = [];
  const files: string[] = [];
  for (const [name, input] of inputs) {
    const copy = Uint8Array.from(input);
    const output = stripAll(input);
    assert.deepEqual(input, copy, `${name}: the input array is not modified`);
    assert.deepEqual(picture(output), picture(input), `${name}: compressed image and colour profile, byte for byte`);
    assert.ok(output.length < input.length, name);
    for (const secret of SECRETS) {
      // The orientation-only block is little-endian, which is the one "Exif..II" allowed to stay.
      if (secret === 'Exif\0\0II' && name.endsWith('-6')) continue;
      assert.ok(!has(output, secret), `${name}: "${secret}" is still in the file`);
    }
    const turned = name.endsWith('-6');
    assert.deepEqual(readFields(output), turned ? { orientation: 6 } : {}, name);
    const blocks = readBlocks(output);
    assert.equal(blocks?.xmp, undefined, name);
    assert.equal(blocks?.hiddenXmp, undefined, name);
    assert.equal(blocks?.exif?.length, turned ? 26 : undefined, `${name}: EXIF is one entry or nothing`);
    assert.equal(stripAll(output), output, `${name}: a second pass changes nothing and returns the same array`);
    writeFileSync(path(`${name}.in`), input);
    writeFileSync(path(`${name}.out`), output);
    names.push(name);
    files.push(path(`${name}.in`), path(`${name}.out`));
  }
  const seen = inspect(files);
  names.forEach((name, i) => {
    const was = seen[i * 2];
    const now = seen[i * 2 + 1];
    assert.equal(now.error, undefined, `${name}: ${now.error}`);
    assert.equal(now.format, was.format, name);
    assert.equal(now.mode, was.mode, `${name}: transparency`);
    assert.equal(now.pixels, was.pixels, `${name}: decoded pixels`);
    assert.equal(now.icc, was.icc, `${name}: colour profile`);
    if (!name.includes('alpha') && !name.includes('lossless')) assert.ok(now.icc, `${name}: has a colour profile`);
    assert.equal(now.xmp, null, name);
    assert.deepEqual(now.iptc, {}, name);
    assert.deepEqual(now.exif, {}, name);
    assert.deepEqual(now.gps, {}, name);
    assert.deepEqual(now.ifd0, name.endsWith('-6') ? { '274': '6' } : {}, `${name}: only the orientation is left`);
    assert.equal(was.ifd0['271'], 'TestCam', `${name}: the input did have metadata`);
  });
});

test('webpmux, webpinfo and dwebp accept stripped WebP files', { skip }, () => {
  for (const [name, input] of inputs) {
    if (!name.startsWith('webp')) continue;
    const output = stripAll(input);
    writeFileSync(path('s.webp'), output);
    execFileSync('webpinfo', ['-quiet', path('s.webp')], { stdio: 'pipe' });
    const info = execFileSync('webpmux', ['-info', path('s.webp')], { stdio: 'pipe' }).toString();
    assert.doesNotMatch(info, /XMP/, name);
    assert.equal(/EXIF/.test(info), name.endsWith('-6'), `${name}: ${info}`);
    const decode = (file: string, bytes: Uint8Array): Buffer => {
      writeFileSync(path(file), bytes);
      execFileSync('dwebp', ['-quiet', path(file), '-pam', '-o', path(`${file}.pam`)], { stdio: 'pipe' });
      return readFileSync(path(`${file}.pam`));
    };
    assert.deepEqual(decode('after.webp', output), decode('before.webp', input), name);
  }
});

test('damaged metadata and compressed XMP are removed, not reported', { skip }, () => {
  const garbage = Uint8Array.from({ length: 300 }, (_, i) => (i * 37 + 11) & 255);
  const jpeg = new Uint8Array(readFileSync(path('plain.jpg')));
  const broken = concat(jpeg.subarray(0, 2), segment(0xe1, concat(ascii('Exif\0\0'), garbage)), segment(0xe1, concat(ascii('http://ns.adobe.com/xap/1.0/\0'), garbage)), segment(0xed, concat(ascii('Photoshop 3.0\0'), garbage)), jpeg.subarray(2));
  assert.throws(() => editFields(broken, { author: 'A' }), { code: 'metadata-invalid' });
  assert.deepEqual(stripAll(broken), jpeg, 'back to the file without the three blocks');
  const png = new Uint8Array(readFileSync(path('plain.png')));
  const hidden = concat(png.subarray(0, 33), pngChunk('iTXt', concat(ascii('XML:com.adobe.xmp\0\x01\0\0\0'), deflateSync(sampleXmp()))), pngChunk('eXIf', garbage), png.subarray(33));
  assert.throws(() => editFields(hidden, { author: 'A' }), { code: 'metadata-invalid' });
  assert.deepEqual(stripAll(hidden), png);
  // After stripping, the file can be edited again.
  assert.deepEqual(readFields(editFields(stripAll(hidden), { author: 'Новый' })), { author: 'Новый' });
});

test('a file without metadata comes back as the same array', { skip }, () => {
  for (const name of ['plain.jpg', 'plain.png', 'plain.webp', 'alpha.webp', 'lossless.webp']) {
    const input = new Uint8Array(readFileSync(path(name)));
    assert.equal(stripAll(input), input, name);
  }
});

test('a multi-picture JPEG: nothing behind the index moves', () => {
  // Start, EXIF, the multi-picture index, XMP and a comment behind it, a scan, the end, then a second picture.
  const tail = concat(Uint8Array.of(0xff, 0xda, 0, 2, 1, 2, 3, 0xff, 0xd9), ascii('SECOND-PICTURE-BYTES'));
  // A valid index that lists only the first picture: the bytes after it are not a picture of the index.
  const mpf = segment(0xe2, concat(ascii('MPF\0'), Uint8Array.of(0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x02, 0xb0, 7, 0, 16, 0, 0, 0, 26, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)));
  const input = concat(
    Uint8Array.of(0xff, 0xd8),
    segment(0xe1, concat(ascii('Exif\0\0'), sampleExif({ orientation: 1 }))),
    mpf,
    segment(0xe1, concat(ascii('http://ns.adobe.com/xap/1.0/\0'), sampleXmp())),
    segment(0xfe, ascii('jpeg comment text')),
    tail,
  );
  const output = stripAll(input);
  const from = (bytes: Uint8Array): number => bytes.length - Buffer.from(bytes).indexOf(Buffer.from(mpf));
  assert.equal(Buffer.from(output).indexOf(Buffer.from(mpf)), 2, 'the index is now right after the start marker');
  assert.equal(from(output), from(input), 'the distance from the index to the end of the file is unchanged');
  assert.deepEqual(output.subarray(output.length - tail.length), tail);
  for (const secret of ['TestCam', 'xmpmeta', 'FixtureTool', 'jpeg comment text']) assert.ok(!has(output, secret), secret);
  assert.equal(stripAll(output), output);
});

test('the public function keeps name and type and rejects other formats', { skip }, async () => {
  const source = new File([inputs.get('jpeg-II-6') as Uint8Array<ArrayBuffer>], 'IMG_0001.JPG', { type: 'image/jpeg' });
  const { file } = await stripMetadata(source);
  assert.equal(file.name, 'IMG_0001.JPG');
  assert.equal(file.type, 'image/jpeg');
  assert.deepEqual(await readMetadata(file), { orientation: 6 });
  await assert.rejects(stripMetadata(new Blob([ascii('GIF89a\x01\0\x01\0\0\0\0;') as Uint8Array<ArrayBuffer>])), (error: unknown) => error instanceof ImageRecodeError && error.code === 'unsupported-format');
});
