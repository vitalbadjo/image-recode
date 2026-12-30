// The HEIF container reader (src/heif/boxes.ts), the EXIF and XMP it hands to
// the metadata transfer, and the errors where the browser cannot read HEIC.
// Pictures themselves are decoded only in a browser: see test/browser/manual.html.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { ImageRecodeError } from '../../src/errors.ts';
import { parseHeif } from '../../src/heif/boxes.ts';
import { brandsOf } from '../../src/heif/brands.ts';
import { colours, decodeHeic, hevcCodec } from '../../src/heif/decode.ts';
import { readHeifBlocks } from '../../src/heif/metadata.ts';
import { openOtherwise } from '../../src/heif/open.ts';
import { carryMetadata } from '../../src/metadata/index.ts';
import { encodeJpeg } from '../../src/jpeg/encode.ts';
import { encodeWebp } from '../../src/webp/encode.ts';
import { readFields } from '../../src/metadata/edit.ts';
import { makeImage } from '../fixtures/synthetic.ts';
import { sampleExif, sampleXmp } from '../fixtures/tiff.js';
import { box, buildHeif, exifItem, imir, irot, ispe, type Build } from './build.ts';

const ascii = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(text, (c) => c.charCodeAt(0));
const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);

/** An RGBA PNG: four coloured quarters, the middle fully and half transparent. */
function png(width: number, height: number): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length);
    head.write(type, 4, 'latin1');
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
    return Buffer.concat([head, data, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = y * (width * 4 + 1) + 1 + x * 4;
      const quarter = (x < width / 2 ? 0 : 1) + (y < height / 2 ? 0 : 2);
      rows.set([[230, 30, 30], [30, 200, 30], [30, 30, 230], [230, 220, 30]][quarter], at);
      const middle = x >= width / 4 && x < (3 * width) / 4 && y >= height / 4 && y < (3 * height) / 4;
      rows[at + 3] = middle ? (x < width / 2 ? 0 : 128) : 255;
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', new Uint8Array())]);
}

/** A file like a phone writes: a grid of two coded tiles, turned, with EXIF and XMP. */
const sample: Build = {
  primary: 10,
  items: [
    { id: 1, type: 'hvc1', data: bytes(1, 2, 3, 4, 5), properties: [ispe(64, 64), box('hvcC', new Uint8Array(23))] },
    { id: 2, type: 'hvc1', data: bytes(6, 7, 8), extents: 3, properties: [ispe(64, 64), box('hvcC', new Uint8Array(23))] },
    { id: 10, type: 'grid', data: bytes(0, 0, 0, 1, 0, 100, 0, 50), inIdat: true, properties: [ispe(100, 50), irot(1), imir(0)] },
    { id: 20, type: 'Exif', data: exifItem(sampleExif(), ascii('Exif\0\0')) },
    { id: 21, type: 'mime', mime: 'application/rdf+xml', data: sampleXmp() },
  ],
  references: [
    ['dimg', 10, 1, 2],
    ['cdsc', 20, 10],
    ['cdsc', 21, 10],
  ],
};

test('reads items, their bytes, properties and references', () => {
  for (const wide of [false, true]) {
    const heif = parseHeif(buildHeif({ ...sample, wide }));
    assert.deepEqual(heif.brands, ['heic', 'mif1', 'heic']);
    assert.equal(heif.primary, 10);
    assert.deepEqual(
      [...heif.items].map(([id, item]) => [id, item.type, item.mime]),
      [[1, 'hvc1', ''], [2, 'hvc1', ''], [10, 'grid', ''], [20, 'Exif', ''], [21, 'mime', 'application/rdf+xml']],
    );
    assert.deepEqual(heif.references(10, 'dimg'), [1, 2]);
    assert.deepEqual(heif.references(20, 'cdsc'), [10]);
    assert.deepEqual(heif.references(10, 'cdsc'), []);
    assert.deepEqual([...heif.data(1)], [1, 2, 3, 4, 5]);
    assert.deepEqual([...heif.data(2)], [6, 7, 8], 'three extents joined');
    assert.deepEqual([...heif.data(10)], [0, 0, 0, 1, 0, 100, 0, 50], 'from the idat box');
    assert.deepEqual(heif.properties(10).map((p) => p.type), ['ispe', 'irot', 'imir']);
    assert.deepEqual([...heif.properties(10)[1].data], [1]);
  }
});

test('a property number 0 means no property, as Samsung phones write it; a number past the properties is an error', () => {
  const withBlanks: Build = { ...sample, items: sample.items.map((item) => (item.id === 10 ? { ...item, blanks: 2 } : item)) };
  const heif = parseHeif(buildHeif(withBlanks));
  assert.deepEqual(heif.properties(10).map((p) => p.type), ['ispe', 'irot', 'imir']);
  // Number 9 where there are fewer properties.
  const file = buildHeif(withBlanks);
  const ipma = file.findIndex((_, i) => file[i] === 0x69 && file[i + 1] === 0x70 && file[i + 2] === 0x6d && file[i + 3] === 0x61);
  const broken = Uint8Array.from(file);
  // The association of the first item: id (2 bytes), count (1), then its first number.
  broken[ipma + 4 + 4 + 4 + 3] = 9;
  const parsed = parseHeif(broken);
  assert.throws(() => parsed.properties(parsed.items.keys().next().value!), (e: unknown) => e instanceof ImageRecodeError && e.code === 'decode-failed');
});

test('brands are read from the first bytes only, and only of an ISO media file', () => {
  assert.deepEqual(brandsOf(buildHeif({ ...sample, brands: ['avif', 'mif1', 'miaf'] }).subarray(0, 64)), ['avif', 'mif1', 'miaf']);
  assert.equal(brandsOf(bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0)), undefined);
  assert.equal(brandsOf(ascii('ftyp')), undefined);
});

test('EXIF and XMP of the picture are handed over; EXIF without what comes before its TIFF header', () => {
  const blocks = readHeifBlocks(buildHeif(sample));
  assert.deepEqual(blocks.exif, sampleExif());
  assert.deepEqual(blocks.xmp, sampleXmp());
  // Blocks that describe another item, or none, are not the picture's.
  const other = readHeifBlocks(buildHeif({ ...sample, references: [['dimg', 10, 1, 2], ['cdsc', 20, 1]] }));
  assert.deepEqual(other, {});
});

test('damaged and cut files end in decode-failed, never in another error', () => {
  const file = buildHeif(sample);
  const fails = (bytes: Uint8Array): boolean => {
    try {
      const heif = parseHeif(bytes);
      for (const id of heif.items.keys()) {
        heif.data(id);
        heif.properties(id);
      }
      readHeifBlocks(bytes);
      return false;
    } catch (error) {
      assert.ok(error instanceof ImageRecodeError, String(error));
      assert.equal(error.code, 'decode-failed');
      return true;
    }
  };
  for (let length = 0; length < file.length; length++) assert.ok(fails(file.subarray(0, length)), `cut at ${length}`);
  // Every byte changed in turn: either still a file, or the same clear error.
  for (let at = 0; at < file.length; at++) {
    for (const value of [0, 0xff, file[at] ^ 0x10]) {
      const changed = Uint8Array.from(file);
      changed[at] = value;
      fails(changed);
    }
  }
  // An offset beyond the end, a size of 1 with a 64-bit size beyond the end, a missing primary item.
  assert.ok(fails(buildHeif({ ...sample, primary: 99 })));
  assert.ok(fails(Uint8Array.from([...file.subarray(0, 8), 0, 0, 0, 1, ...ascii('free'), 0, 0, 0, 1, 0, 0, 0, 0])));
});

/** A 'colr' box body of type 'prof': an ICC profile with only its three colourant tags, no name. */
function profile(xyz: number[]): Uint8Array {
  const icc = new Uint8Array(132 + 3 * 12 + 3 * 20);
  const view = new DataView(icc.buffer);
  view.setUint32(0, icc.length);
  icc.set(ascii('acsp'), 36);
  view.setUint32(128, 3);
  ['rXYZ', 'gXYZ', 'bXYZ'].forEach((tag, c) => {
    const at = 132 + 36 + c * 20;
    icc.set(ascii(tag), 132 + c * 12);
    view.setUint32(136 + c * 12, at);
    view.setUint32(140 + c * 12, 20);
    icc.set(ascii('XYZ '), at);
    for (let k = 0; k < 3; k++) view.setInt32(at + 8 + k * 4, Math.round(xyz[c * 3 + k] * 65536));
  });
  return Uint8Array.from([...ascii('prof'), ...icc]);
}
const nclx = (primaries: number, transfer: number, matrix: number, full: boolean): Uint8Array =>
  Uint8Array.from([...ascii('nclx'), 0, primaries, 0, transfer, 0, matrix, full ? 128 : 0]);

test('colours: Display P3 is known by its primaries in an ICC profile; nclx, sRGB and no profile stay as they were', () => {
  const p3 = profile([0.515106, 0.241196, -0.001053, 0.291946, 0.692245, 0.041885, 0.157150, 0.066574, 0.784073]);
  const srgb = profile([0.436066, 0.222488, 0.013916, 0.385147, 0.716873, 0.097076, 0.143066, 0.060608, 0.714096]);
  const colr = (data: Uint8Array) => ({ type: 'colr', data });
  const plain = { primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'smpte170m', fullRange: true };
  assert.deepEqual(colours([]), plain);
  assert.deepEqual(colours([colr(srgb)]), plain);
  assert.deepEqual(colours([colr(p3)]), { ...plain, primaries: 'smpte432' });
  // The tile's box goes first; the picture's is used when the tile has none.
  assert.deepEqual(colours([{ type: 'ispe', data: new Uint8Array(8) }, colr(p3)]), { ...plain, primaries: 'smpte432' });
  // nclx says it all, whatever profile is there too.
  assert.deepEqual(colours([colr(p3), colr(nclx(1, 13, 6, true))]), plain);
  assert.deepEqual(colours([colr(nclx(9, 16, 9, false))]), { primaries: 'bt2020', transfer: 'pq', matrix: 'bt2020-ncl', fullRange: false });
  // A profile cut short is no profile.
  for (let n = 4; n < p3.length; n += 7) assert.equal(colours([colr(p3.subarray(0, n))]).primaries, 'bt709', `cut at ${n}`);
});

test('the codec name of an HEVC stream is written as WebCodecs expects', () => {
  // Main Still Picture, level 60, from a file written by macOS.
  const record = Buffer.from('010370000000b000000000003cf000fcfdf8f800000b03', 'hex');
  assert.equal(hevcCodec(record), 'hvc1.3.e.L60.b0');
  // Main, high tier, profile space B.
  const main = Uint8Array.from(record);
  main[1] = 0x80 | 0x20 | 1;
  main[2] = 0x60;
  main[3] = main[4] = main[5] = 0;
  assert.equal(hevcCodec(main), 'hvc1.B1.6.H60.b0');
  assert.throws(() => hevcCodec(new Uint8Array(10)), ImageRecodeError);
});

test('without WebCodecs, HEIC ends in an error that says this browser cannot read it', async () => {
  await assert.rejects(decodeHeic(buildHeif(sample)), (error: ImageRecodeError) => {
    assert.equal(error.code, 'decode-failed');
    assert.match(error.message, /This browser cannot read HEIC: it has no video decoder/);
    return true;
  });
  // Through the way the core takes for a file the browser could not open.
  await assert.rejects(openOtherwise(new Blob([buildHeif(sample) as Uint8Array<ArrayBuffer>]), new Error('refused'), undefined, []), /cannot read HEIC/);
});

test('a browser without an HEVC decoder: the same error, and the decoder is not used', async () => {
  const calls: string[] = [];
  const globals = globalThis as Record<string, unknown>;
  globals.VideoDecoder = class {
    state = 'unconfigured';
    static isConfigSupported = async (config: { codec: string }) => (calls.push(config.codec), { supported: false });
    configure() {
      calls.push('configure');
    }
    decode() {}
    async flush() {}
    close() {
      this.state = 'closed';
    }
  };
  globals.OffscreenCanvas = class {
    width: number;
    height: number;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
    }
    getContext() {
      return { drawImage() {} };
    }
  };
  try {
    await assert.rejects(decodeHeic(buildHeif(sample)), /This browser cannot read HEIC: it has no HEVC decoder/);
    assert.deepEqual(calls, ['hvc1.0.0.L0']);
  } finally {
    delete globals.VideoDecoder;
    delete globals.OffscreenCanvas;
  }
});

test('AVIF and other files the browser could not open say what they are', async () => {
  const avif = buildHeif({ ...sample, brands: ['avif', 'mif1', 'miaf'] });
  await assert.rejects(openOtherwise(new Blob([avif as Uint8Array<ArrayBuffer>]), null, undefined, []), /This browser cannot read AVIF/);
  await assert.rejects(openOtherwise(new Blob([ascii('not a picture')]), null, undefined, []), /could not read this file as an image/);
  // A HEIC file whose picture is AV1.
  const inside = buildHeif({ ...sample, primary: 1, items: [{ id: 1, type: 'av01', data: bytes(1), properties: [ispe(1, 1)] }], references: [] });
  await assert.rejects(decodeHeic(inside), /This browser cannot read AVIF/);
});

test('EXIF and XMP go from HEIC into JPEG, WebP and PNG, with the orientation set upright', async () => {
  const image = makeImage('scene', 16, 12);
  const outputs = {
    jpeg: encodeJpeg(image),
    webp: encodeWebp(image),
    png: png(16, 12),
  };
  for (const [format, output] of Object.entries(outputs)) {
    for (const gps of [false, true]) {
      const { bytes: result, warnings } = await carryMetadata(buildHeif(sample), output, { gps, width: 16, height: 12 });
      assert.deepEqual(warnings, [], format);
      const fields = readFields(result);
      assert.equal(fields.orientation, 1, `${format}: the pixels are already upright`);
      assert.equal(Boolean(fields.location), gps, `${format}: GPS only with keep-with-gps`);
      assert.ok(Buffer.from(result).includes('xmpmeta'), `${format}: XMP carried`);
    }
  }
  // A damaged HEIC costs the metadata, never the image.
  const cut = buildHeif(sample).subarray(0, 300);
  await assert.rejects(carryMetadata(cut, outputs.jpeg, { gps: false, width: 16, height: 12 }), ImageRecodeError);
});

// Files written by macOS itself, from pictures made here. Elsewhere this part is skipped.
const sips = existsSync('/usr/bin/sips') && process.platform === 'darwin';
const scratch = sips ? mkdtempSync(join(tmpdir(), 'heif-')) : '';
after(() => scratch && rmSync(scratch, { recursive: true, force: true }));

test('files written by macOS: grid, transparency, turn, EXIF', { skip: sips ? false : 'needs sips (macOS)' }, () => {
  const make = (name: string, format: string): Uint8Array => {
    const input = join(scratch, `${name}.png`);
    writeFileSync(input, png(96, 64));
    const output = join(scratch, `${name}.${format}`);
    execFileSync('/usr/bin/sips', ['-s', 'format', format, input, '--out', output], { stdio: 'ignore' });
    return new Uint8Array(readFileSync(output));
  };
  for (const format of ['heic', 'avif']) {
    const file = make('small', format);
    const heif = parseHeif(file);
    const kind = format === 'heic' ? 'hvc1' : 'av01';
    const picture = heif.items.get(heif.primary)!.type === 'grid' ? heif.references(heif.primary, 'dimg')[0] : heif.primary;
    assert.equal(heif.items.get(picture)!.type, kind);
    readHeifBlocks(file);
    // The alpha picture says what it is.
    const alpha = [...heif.items.keys()].find((id) => heif.references(id, 'auxl').includes(heif.primary));
    assert.ok(alpha, `${format}: transparency is a second picture`);
    if (format === 'heic') assert.match(hevcCodec(heif.properties(picture).find((p) => p.type === 'hvcC')!.data), /^hvc1\.\d/);
    for (let length = 0; length < file.length; length += 97) {
      assert.throws(() => {
        const cut = parseHeif(file.subarray(0, length));
        for (const id of cut.items.keys()) cut.data(id);
      }, ImageRecodeError, `cut at ${length}`);
    }
  }
});
