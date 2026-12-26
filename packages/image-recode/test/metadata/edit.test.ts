// Editing single metadata fields. Pillow reads every result on its own, and
// the compressed image is compared byte for byte before and after.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { ImageRecodeError } from '../../src/errors.ts';
import { readBlocks } from '../../../edit-metadata/src/image/container.ts';
import { editMetadata, readMetadata } from '../../src/index.ts';
import { editFields, readFields } from '../../src/metadata/edit.ts';
import type { MetadataEdit, MetadataValues } from '../../src/types.ts';
import { hasLibwebp } from '../codec/reference.ts';
import { MAKER_NOTE, buildTiff, sampleExif, sampleXmp } from '../fixtures/tiff.js';
import { hasPillow, hasWebpmux, inspect, pil, type Inspection } from './tools.ts';

const skip =
  hasPillow() && hasWebpmux() && hasLibwebp() ? false : 'Pillow, webpmux or the libwebp tools are not installed';

const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));
const concat = (...parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts));
const has = (bytes: Uint8Array, text: string): boolean => Buffer.from(bytes).includes(text, 0, 'utf8');
const be16 = (n: number): Uint8Array => Uint8Array.of(n >> 8, n & 255);
const be32 = (n: number): Uint8Array => Uint8Array.of(n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255);

function jpegSegment(marker: number, payload: Uint8Array): Uint8Array {
  return concat(Uint8Array.of(0xff, marker), be16(payload.length + 2), payload);
}

/** Put blocks into a plain JPEG by hand, right after the start marker. */
function jpegWith(jpeg: Uint8Array, exif?: Uint8Array, xmp?: Uint8Array, iptc?: Uint8Array): Uint8Array {
  const parts = [jpeg.subarray(0, 2)];
  if (exif) parts.push(jpegSegment(0xe1, concat(ascii('Exif\0\0'), exif)));
  if (xmp) parts.push(jpegSegment(0xe1, concat(ascii('http://ns.adobe.com/xap/1.0/\0'), xmp)));
  if (iptc) parts.push(jpegSegment(0xed, concat(ascii('Photoshop 3.0\0'), iptc)));
  return concat(...parts, jpeg.subarray(2));
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const body = concat(ascii(type), data);
  return concat(be32(data.length), body, be32(crc32(body)));
}

function pngWith(png: Uint8Array, exif?: Uint8Array, xmp?: Uint8Array): Uint8Array {
  const parts = [png.subarray(0, png.length - 12)];
  if (exif) parts.push(pngChunk('eXIf', exif));
  if (xmp) parts.push(pngChunk('iTXt', concat(ascii('XML:com.adobe.xmp\0\0\0\0\0'), xmp)));
  return concat(...parts, png.subarray(png.length - 12));
}

/** A Photoshop block with an IPTC record, a digest and one unrelated resource. */
function photoshopBlock(): Uint8Array {
  const set = (n: number, text: string): Uint8Array => {
    const data = new TextEncoder().encode(text);
    return concat(Uint8Array.of(0x1c, 2, n), be16(data.length), data);
  };
  const resource = (id: number, data: Uint8Array): Uint8Array =>
    concat(ascii('8BIM'), be16(id), Uint8Array.of(0, 0), be32(data.length), data, new Uint8Array(data.length & 1));
  const record = concat(
    set(0, '\0\x04'),
    set(5, 'Object name'),
    set(25, 'keyword'),
    set(55, '20200102'),
    set(60, '030405+0000'),
    set(80, 'Old Iptc Author'),
    set(90, 'Old Iptc City'),
    set(101, 'Old Iptc Country'),
    set(116, 'Old Iptc Rights'),
    set(120, 'Old Iptc Caption'),
  );
  return concat(resource(0x03ed, new Uint8Array(16).fill(7)), resource(0x0404, record), resource(0x0425, new Uint8Array(16).fill(9)));
}

/** The parts of a file that hold the image, with metadata blocks left out. */
function imageData(file: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  if (file[0] === 0xff) {
    let at = 2;
    while (file[at] === 0xff && file[at + 1] !== 0xda) {
      const end = at + 2 + ((file[at + 2] << 8) | file[at + 3]);
      // Everything but EXIF/XMP (APP1) and Photoshop/IPTC (APP13).
      if (file[at + 1] !== 0xe1 && file[at + 1] !== 0xed) parts.push(file.subarray(at, end));
      at = end;
    }
    parts.push(file.subarray(at));
  } else if (file[0] === 0x89) {
    for (let at = 8; at < file.length; ) {
      const end = at + 12 + new DataView(file.buffer, file.byteOffset).getUint32(at);
      const type = String.fromCharCode(...file.subarray(at + 4, at + 8));
      if (type !== 'eXIf' && type !== 'iTXt') parts.push(file.subarray(at, end));
      at = end;
    }
  } else {
    for (let at = 12; at < file.length; ) {
      const size = new DataView(file.buffer, file.byteOffset).getUint32(at + 4, true);
      const type = String.fromCharCode(...file.subarray(at, at + 4));
      if (type !== 'EXIF' && type !== 'XMP ' && type !== 'VP8X') parts.push(file.subarray(at, at + 8 + size));
      at += 8 + size + (size & 1);
    }
  }
  return concat(...parts);
}

const FULL: MetadataEdit = {
  author: 'Виталий Жальнин',
  description: 'Закат над рекой & <мост>',
  copyright: '© 2026 Все права защищены',
  takenAt: '2021-12-31T23:59:58+03:00',
  location: { latitude: 55.751244, longitude: 37.618423, altitude: 156.25 },
};

let dir = '';
/** Inputs by name: every container, without metadata, with EXIF in each byte order, with EXIF and XMP. */
const inputs = new Map<string, Uint8Array>();
const path = (name: string): string => join(dir, name);

function seen(files: [string, Uint8Array][]): Inspection[] {
  const names = files.map(([name, bytes]) => {
    writeFileSync(path(name), bytes);
    return path(name);
  });
  return inspect(names);
}

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ImageRecodeError, String(error));
    return error.code;
  }
  return 'no error';
}

before(() => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), 'image-recode-edit-'));
  const read = (name: string): Uint8Array => new Uint8Array(readFileSync(path(name)));
  for (const ext of ['jpg', 'png', 'webp']) pil('make-icc', path(`plain.${ext}`), '48', '36');
  pil('make', path('alpha.png'), '48', '36');
  execFileSync('cwebp', ['-quiet', path('alpha.png'), '-o', path('alpha.webp')]);
  execFileSync('cwebp', ['-quiet', '-lossless', path('alpha.png'), '-o', path('lossless.webp')]);
  const xmp = sampleXmp();
  writeFileSync(path('xmp.bin'), xmp);
  const webpWith = (base: string, exifFile?: string, withXmp = false): Uint8Array => {
    let current = base;
    if (exifFile) {
      execFileSync('webpmux', ['-set', 'exif', path(exifFile), path(current), '-o', path('w1.webp')], { stdio: 'pipe' });
      current = 'w1.webp';
    }
    if (withXmp) {
      execFileSync('webpmux', ['-set', 'xmp', path('xmp.bin'), path(current), '-o', path('w2.webp')], { stdio: 'pipe' });
      current = 'w2.webp';
    }
    return read(current);
  };
  for (const order of ['II', 'MM']) writeFileSync(path(`exif-${order}.bin`), sampleExif({ little: order === 'II' }));

  inputs.set('jpeg-none', read('plain.jpg'));
  inputs.set('png-none', read('plain.png'));
  inputs.set('webp-none', read('plain.webp'));
  inputs.set('webp-alpha-none', read('alpha.webp'));
  inputs.set('webp-lossless-none', read('lossless.webp'));
  for (const order of ['II', 'MM']) {
    const exif = read(`exif-${order}.bin`);
    inputs.set(`jpeg-exif-${order}`, jpegWith(read('plain.jpg'), exif));
    inputs.set(`png-exif-${order}`, pngWith(read('plain.png'), exif));
    inputs.set(`webp-exif-${order}`, webpWith('plain.webp', `exif-${order}.bin`));
    inputs.set(`jpeg-both-${order}`, jpegWith(read('plain.jpg'), exif, xmp, photoshopBlock()));
    inputs.set(`png-both-${order}`, pngWith(read('plain.png'), exif, xmp));
    inputs.set(`webp-both-${order}`, webpWith('alpha.webp', `exif-${order}.bin`, true));
  }
});

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('setting every field: read back, seen by Pillow, image bytes untouched', { skip }, () => {
  assert.equal(inputs.size, 17);
  const results: [string, Uint8Array][] = [];
  for (const [name, input] of inputs) {
    const copy = Uint8Array.from(input);
    const output = editFields(input, FULL);
    assert.deepEqual(input, copy, `${name}: the input array is not modified`);
    assert.deepEqual(imageData(output), imageData(input), `${name}: compressed image and other blocks`);
    assert.deepEqual(readFields(output), { ...readFields(input), ...FULL } as MetadataValues, `${name}: read back`);
    results.push([`${name}.out`, output]);
  }
  const before = seen([...inputs].map(([name, bytes]) => [`${name}.in`, bytes]));
  seen(results).forEach((after, i) => {
    const name = results[i][0];
    assert.equal(after.error, undefined, `${name}: ${after.error}`);
    assert.equal(after.format, before[i].format, name);
    assert.equal(after.pixels, before[i].pixels, `${name}: decoded pixels`);
    assert.equal(after.icc, before[i].icc, `${name}: colour profile`);
    assert.equal(after.mode, before[i].mode, `${name}: transparency`);
    assert.equal(after.ifd0['315'], FULL.author, `${name}: Artist`);
    assert.equal(after.ifd0['270'], FULL.description, `${name}: ImageDescription`);
    assert.equal(after.ifd0['33432'], FULL.copyright, `${name}: Copyright`);
    assert.equal(after.exif['36867'], '2021:12:31 23:59:58', `${name}: DateTimeOriginal`);
    assert.equal(after.exif['36881'], '+03:00', `${name}: OffsetTimeOriginal`);
    assert.equal(after.gps['1'], 'N', name);
    assert.equal(after.gps['2'], '(55.0, 45.0, 4.4784)', name);
    assert.equal(after.gps['3'], 'E', name);
    assert.equal(after.gps['4'], '(37.0, 37.0, 6.3228)', name);
    assert.equal(after.gps['6'], '156.25', name);
    assert.equal(after.byteOrder, name.includes('MM') ? 'MM' : 'II', `${name}: byte order`);
    if (name.includes('both')) {
      const xmp = after.xmp ?? '';
      assert.match(xmp, /<rdf:li>Виталий Жальнин<\/rdf:li>/, name);
      assert.match(xmp, /Закат над рекой &amp; &lt;мост&gt;/, name);
      assert.match(xmp, /© 2026 Все права защищены/, name);
      assert.match(xmp, /<exif:DateTimeOriginal[^>]*>2021-12-31T23:59:58\+03:00</, name);
      assert.match(xmp, /<exif:GPSLatitude[^>]*>55,45\.074640N</, name);
      assert.match(xmp, /<exif:GPSLongitude[^>]*>37,37\.105380E</, name);
      assert.doesNotMatch(xmp, /Ann Author|Testville|44,49|20,27/, `${name}: old XMP values`);
      assert.match(xmp, /xmp:CreatorTool="FixtureTool 2"/, `${name}: other XMP stays`);
    } else {
      assert.equal(after.xmp, null, `${name}: XMP is not created`);
    }
  });
});

test('unknown tags, the thumbnail and MakerNote stay exactly where they were', { skip }, () => {
  for (const [name, input] of inputs) {
    if (!name.includes('exif') && !name.includes('both')) continue;
    const output = editFields(input, { author: 'New Author', takenAt: '2022-02-02T02:02:02' });
    const was = readBlocks(input)?.exif;
    const now = readBlocks(output)?.exif;
    assert.ok(was && now);
    const at = Buffer.from(was).indexOf(MAKER_NOTE);
    assert.ok(at > 0);
    assert.equal(Buffer.from(now).indexOf(MAKER_NOTE), at, `${name}: MakerNote did not move`);
    for (const kept of ['TestCam', 'Model T', 'R98', 'THUMBNAIL-PIXELS', 'fixture 1.0']) {
      assert.equal(Buffer.from(now).indexOf(kept), Buffer.from(was).indexOf(kept), `${name}: ${kept}`);
    }
    assert.ok(now.length > was.length, `${name}: new values are appended`);
    assert.deepEqual(now.subarray(8, 8 + 2), new Uint8Array(2), `${name}: the old directory is blanked`);
  }
  const [after] = seen([['unknown.jpg', editFields(inputs.get('jpeg-exif-MM') ?? new Uint8Array(), { author: 'New Author' })]]);
  assert.equal(after.ifd0['271'], 'TestCam');
  assert.equal(after.ifd0['274'], '6', 'orientation is left alone');
  assert.equal(after.exif['33434'], '0.008');
  assert.equal(after.exif['37500']?.includes('MAKERNOTE'), true);
  assert.equal(after.gps['2'], '(44.0, 49.0, 12.34)');
});

test('removing each field removes only that field', { skip }, () => {
  const fields = ['author', 'description', 'copyright', 'takenAt', 'location'] as const;
  const files: [string, Uint8Array][] = [];
  const expected: MetadataValues[] = [];
  for (const base of ['jpeg-both-II', 'png-both-MM', 'webp-both-II', 'jpeg-none']) {
    const full = editFields(inputs.get(base) ?? new Uint8Array(), FULL);
    for (const field of fields) {
      const output = editFields(full, { [field]: null });
      const values = readFields(output);
      const want = { ...readFields(full) };
      delete want[field];
      assert.deepEqual(values, want, `${base} without ${field}`);
      assert.deepEqual(imageData(output), imageData(full), `${base} without ${field}: image bytes`);
      files.push([`${base}-no-${field}`, output]);
      expected.push(want);
    }
  }
  seen(files).forEach((after, i) => {
    const name = files[i][0];
    const want = expected[i];
    assert.equal(after.error, undefined, name);
    assert.equal(after.ifd0['315'], want.author, `${name}: Artist`);
    assert.equal(after.ifd0['270'], want.description, `${name}: ImageDescription`);
    assert.equal(after.ifd0['33432'], want.copyright, `${name}: Copyright`);
    assert.equal(after.exif['36867'], want.takenAt ? '2021:12:31 23:59:58' : undefined, `${name}: DateTimeOriginal`);
    assert.equal(after.exif['36881'], want.takenAt ? '+03:00' : undefined, `${name}: OffsetTimeOriginal`);
    assert.equal(after.gps['2'], want.location ? '(55.0, 45.0, 4.4784)' : undefined, `${name}: GPS`);
    if (!want.location) assert.equal(after.ifd0['34853'], undefined, `${name}: GPS pointer`);
  });
});

test('old values are wiped from the file, not just unlinked', { skip }, () => {
  for (const base of ['jpeg-both-II', 'png-both-MM', 'webp-both-II']) {
    const first = editFields(inputs.get(base) ?? new Uint8Array(), { ...FULL, author: 'Secret Old Author', description: 'Secret old caption' });
    assert.ok(has(first, 'Secret Old Author'));
    const second = editFields(first, { author: 'Someone Else', description: null });
    assert.ok(!has(second, 'Secret Old Author'), `${base}: old author`);
    assert.ok(!has(second, 'Secret old caption'), `${base}: old description`);
  }
});

test('removing the place removes GPS, MakerNote and every location property', { skip }, () => {
  const files: [string, Uint8Array][] = [];
  for (const base of ['jpeg-both-II', 'jpeg-both-MM', 'png-both-II', 'webp-both-MM']) {
    const output = editFields(inputs.get(base) ?? new Uint8Array(), { location: null });
    for (const secret of [MAKER_NOTE, 'GPS', 'Testville', '44,49.2056N', '20,27.7201E', 'Old Iptc City', 'Old Iptc Country']) {
      assert.ok(!has(output, secret), `${base}: "${secret}" is still in the file`);
    }
    assert.equal(readFields(output).location, undefined);
    files.push([`${base}-noplace`, output]);
  }
  for (const after of seen(files)) {
    assert.deepEqual(after.gps, {});
    assert.equal(after.exif['37500'], undefined, 'MakerNote');
    assert.equal(after.ifd0['271'], 'TestCam');
    assert.equal(after.exif['36867'], '2024:05:06 07:08:09');
  }
});

test('IPTC in JPEG: changed fields are removed, the rest and other resources stay', { skip }, () => {
  const input = inputs.get('jpeg-both-II') ?? new Uint8Array();
  const [was, author, all] = seen([
    ['iptc-in.jpg', input],
    ['iptc-author.jpg', editFields(input, { author: 'New' })],
    ['iptc-all.jpg', editFields(input, FULL)],
  ]);
  assert.equal(was.iptc['2:80'], 'Old Iptc Author');
  assert.equal(author.iptc['2:80'], undefined);
  assert.equal(author.iptc['2:120'], 'Old Iptc Caption');
  assert.equal(author.iptc['2:90'], 'Old Iptc City');
  for (const gone of ['2:80', '2:120', '2:116', '2:55', '2:60', '2:90', '2:101']) assert.equal(all.iptc[gone], undefined, gone);
  assert.equal(all.iptc['2:5'], 'Object name');
  assert.equal(all.iptc['2:25'], 'keyword');
  const output = editFields(input, FULL);
  assert.ok(Buffer.from(output).includes(Buffer.concat([ascii('8BIM'), be16(0x03ed)])), 'unrelated Photoshop resource stays');
  assert.ok(!Buffer.from(output).includes(Buffer.concat([ascii('8BIM'), be16(0x0425)])), 'the stale IPTC digest is removed');
  // Fields that were not edited leave the IPTC block untouched.
  const turned = editFields(input, { orientation: 1 });
  assert.ok(Buffer.from(turned).includes(Buffer.from(photoshopBlock())));
});

test('EXIF wins over XMP when reading; XMP fills the gaps', () => {
  const exif = buildTiff({ ifd0: [[0x013b, 2, 'Exif Author'], [0x8769, 4, { ifd: [[0x9003, 2, '2020:01:02 03:04:05']] }]] });
  const xmp = new TextEncoder().encode(
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description photoshop:DateCreated="1999-09-09T09:09:09" ' +
      'exif:GPSLatitude="10,30.0N" exif:GPSLongitude="20,15.0W">' +
      '<dc:creator><rdf:Seq><rdf:li>Xmp Author</rdf:li><rdf:li>Second</rdf:li></rdf:Seq></dc:creator>' +
      '<dc:rights><rdf:Alt><rdf:li xml:lang="x-default">Xmp &amp; Rights</rdf:li></rdf:Alt></dc:rights>' +
      '</rdf:Description></rdf:RDF></x:xmpmeta>',
  );
  const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xda, 0, 2, 0xff, 0xd9);
  assert.deepEqual(readFields(jpegWith(jpeg, exif, xmp)), {
    author: 'Exif Author',
    takenAt: '2020-01-02T03:04:05',
    copyright: 'Xmp & Rights',
    location: { latitude: 10.5, longitude: -20.25 },
  });
  assert.deepEqual(readFields(jpegWith(jpeg, undefined, xmp)).author, 'Xmp Author');
  assert.deepEqual(readFields(jpeg), {});
});

test('a field written in XMP as attribute and as element is replaced in both forms', () => {
  const xmp = new TextEncoder().encode(
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF>' +
      '<rdf:Description rdf:about="" tiff:Artist="Attr Artist" exif:DateTimeOriginal="2001-01-01T01:01:01" dc:title="Keep"/>' +
      '<rdf:Description rdf:about=""><dc:creator><rdf:Seq><rdf:li>Elem Author</rdf:li></rdf:Seq></dc:creator>' +
      '<photoshop:DateCreated>2002-02-02T02:02:02</photoshop:DateCreated><tiff:Copyright>Elem Rights</tiff:Copyright>' +
      '</rdf:Description></rdf:RDF></x:xmpmeta>',
  );
  const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xda, 0, 2, 0xff, 0xd9);
  const output = editFields(jpegWith(jpeg, undefined, xmp), { author: 'Only One', takenAt: '2030-03-03T03:03:03Z', copyright: null });
  const text = new TextDecoder().decode(readBlocks(output)?.xmp);
  assert.doesNotMatch(text, /Attr Artist|Elem Author|2001-01-01|2002-02-02|Elem Rights|tiff:Copyright/);
  assert.equal(text.match(/Only One/g)?.length, 1);
  assert.match(text, /dc:title="Keep"/);
  assert.match(text, /^<x:xmpmeta xmlns:x="adobe:ns:meta\/"><rdf:RDF><rdf:Description rdf:about="" dc:title="Keep"><dc:creator xmlns:dc=/);
  assert.deepEqual(readFields(output), { author: 'Only One', takenAt: '2030-03-03T03:03:03+00:00' });
});

test('orientation: JPEG and PNG take it, WebP refuses', { skip }, () => {
  const files: [string, Uint8Array][] = [];
  for (const base of ['jpeg-none', 'jpeg-both-MM', 'png-none', 'png-exif-II']) {
    const output = editFields(inputs.get(base) ?? new Uint8Array(), { orientation: 8 });
    assert.equal(readFields(output).orientation, 8);
    files.push([`${base}-turn`, output]);
    files.push([`${base}-unturn`, editFields(output, { orientation: null })]);
  }
  seen(files).forEach((after, i) => {
    assert.equal(after.ifd0['274'], i % 2 === 0 ? '8' : undefined, files[i][0]);
    if (files[i][0].includes('both')) assert.match(after.xmp ?? '', i % 2 === 0 ? /tiff:Orientation="8"/ : /^(?![\s\S]*tiff:Orientation)/);
  });
  assert.equal(codeOf(() => editFields(inputs.get('webp-none') ?? new Uint8Array(), { orientation: 6 })), 'invalid-options');
});

test('a file without metadata gets a small EXIF block; removing everything leaves none', { skip }, () => {
  for (const base of ['jpeg-none', 'png-none', 'webp-none', 'webp-lossless-none']) {
    const input = inputs.get(base) ?? new Uint8Array();
    assert.equal(editFields(input, {}), input, `${base}: an empty edit returns the same array`);
    assert.deepEqual(editFields(input, { author: null, location: null }), input, `${base}: removing what is not there`);
    const one = editFields(input, { author: 'A' });
    assert.ok(one.length - input.length < 80, `${base}: grew by ${one.length - input.length} bytes`);
    const none = editFields(one, { author: null });
    assert.equal(readBlocks(none)?.exif, undefined, `${base}: the empty EXIF block is dropped`);
    assert.deepEqual(imageData(none), imageData(input));
  }
});

test('twenty edits in a row keep the file valid', { skip }, () => {
  let file = inputs.get('jpeg-both-MM') ?? new Uint8Array();
  for (let i = 0; i < 20; i++) {
    file = editFields(file, {
      author: `Author ${i}`,
      takenAt: i % 2 ? `2020-01-${String(i + 1).padStart(2, '0')}T00:00:00+01:00` : null,
      location: i % 3 ? { latitude: i, longitude: -i } : null,
    });
  }
  const [after] = seen([['twenty.jpg', file]]);
  assert.equal(after.error, undefined);
  assert.equal(after.ifd0['315'], 'Author 19');
  assert.equal(after.exif['36867'], '2020:01:20 00:00:00');
  assert.equal(after.gps['2'], '(19.0, 0.0, 0.0)');
  assert.equal(after.ifd0['271'], 'TestCam');
  assert.ok(file.length < 9000, `file is ${file.length} bytes after twenty edits`);
});

test('damaged metadata gives metadata-invalid and never a half-written file', () => {
  const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xda, 0, 2, 0xff, 0xd9);
  const good = sampleExif();
  const damaged: [string, Uint8Array][] = [
    ['random bytes', Uint8Array.from({ length: 200 }, (_, i) => (i * 31 + 5) & 255)],
    ['wrong version', Uint8Array.from(good, (b, i) => (i === 2 ? 43 : b))],
    ['directory past the end', Uint8Array.from(good, (b, i) => (i === 4 || i === 5 ? 0xff : b))],
    ['truncated', good.subarray(0, 12)],
  ];
  for (const [name, exif] of damaged) {
    const input = jpegWith(jpeg, exif);
    const copy = Uint8Array.from(input);
    assert.equal(codeOf(() => editFields(input, { author: 'A' })), 'metadata-invalid', name);
    assert.deepEqual(input, copy, `${name}: the input is untouched`);
    assert.deepEqual(readFields(input), {}, `${name}: reading shows nothing instead of failing`);
  }
  // A GPS pointer into nowhere only matters when the place is edited.
  const stray = buildTiff({ ifd0: [[0x010f, 2, 'Cam'], [0x8825, 4, [0xfffff0]]] });
  assert.equal(readFields(editFields(jpegWith(jpeg, stray), { author: 'A' })).author, 'A');
  assert.equal(codeOf(() => editFields(jpegWith(jpeg, stray), { location: null })), 'metadata-invalid');

  const utf16 = new Uint8Array(Buffer.from('\ufeff<x:xmpmeta xmlns:x="adobe:ns:meta/"/>', 'utf16le'));
  assert.equal(codeOf(() => editFields(jpegWith(jpeg, undefined, utf16), { author: 'A' })), 'metadata-invalid');
  const badIptc = concat(ascii('8BIM'), be16(0x0404), Uint8Array.of(0, 0), be32(6), Uint8Array.of(0x1c, 2, 80, 0, 99, 65));
  assert.equal(codeOf(() => editFields(jpegWith(jpeg, undefined, undefined, badIptc), { author: 'A' })), 'metadata-invalid');
  assert.equal(codeOf(() => editFields(jpegWith(jpeg, undefined, undefined, badIptc), { orientation: 1 })), 'no error');
});

test('a PNG with compressed XMP is refused instead of leaving old values behind', () => {
  const png = concat(
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    pngChunk('IHDR', Uint8Array.of(0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0)),
    pngChunk('iTXt', concat(ascii('XML:com.adobe.xmp\0\x01\0\0\0'), deflateSync(sampleXmp()))),
    pngChunk('IDAT', deflateSync(Uint8Array.of(0, 0))),
    pngChunk('IEND', new Uint8Array(0)),
  );
  assert.equal(codeOf(() => editFields(png, { author: 'A' })), 'metadata-invalid');
});

test('a block too large for a JPEG segment is refused for JPEG only', { skip }, () => {
  const long = 'д'.repeat(40000); // 80 KB in UTF-8
  const jpeg = inputs.get('jpeg-both-II') ?? new Uint8Array();
  const copy = Uint8Array.from(jpeg);
  assert.equal(codeOf(() => editFields(jpeg, { description: long })), 'metadata-too-large');
  assert.deepEqual(jpeg, copy);
  for (const base of ['png-both-II', 'webp-both-II']) {
    const output = editFields(inputs.get(base) ?? new Uint8Array(), { description: long });
    assert.equal(readFields(output).description, long, base);
  }
});

test('wrong edits and wrong files are rejected with a code', () => {
  const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xda, 0, 2, 0xff, 0xd9);
  const wrong: unknown[] = [
    { author: '' },
    { author: 5 },
    { description: 'a\0b' },
    { takenAt: '2024-05-06' },
    { takenAt: '2024:05:06 07:08:09' },
    { takenAt: new Date() },
    { location: { latitude: 91, longitude: 0 } },
    { location: { latitude: 0, longitude: 181 } },
    { location: { latitude: 0 } },
    { location: { latitude: 0, longitude: 0, altitude: Number.NaN } },
    { orientation: 0 },
    { orientation: 9 },
    { orientation: 1.5 },
    { title: 'x' },
    null,
  ];
  for (const edit of wrong) {
    assert.equal(codeOf(() => editFields(jpeg, edit as MetadataEdit)), 'invalid-options', JSON.stringify(edit));
  }
  const gif = new TextEncoder().encode('GIF89a\x01\x00\x01\x00\x00\x00\x00;');
  assert.equal(codeOf(() => editFields(gif, { author: 'A' })), 'unsupported-format');
  assert.equal(codeOf(() => readFields(gif)), 'unsupported-format');
});

test('dates and places round-trip in every shape', () => {
  const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xda, 0, 2, 0xff, 0xd9);
  for (const takenAt of ['2024-05-06T07:08:09', '2024-05-06T07:08:09-09:30', '2024-05-06T07:08:09.123+05:45', '1970-01-01T00:00:00+00:00']) {
    assert.equal(readFields(editFields(jpeg, { takenAt })).takenAt, takenAt);
  }
  assert.equal(readFields(editFields(jpeg, { takenAt: '2024-05-06T07:08:09Z' })).takenAt, '2024-05-06T07:08:09+00:00');
  const places = [
    { latitude: 0, longitude: 0 },
    { latitude: -90, longitude: -180, altitude: -418.5 },
    { latitude: 89.9999999, longitude: 179.9999999, altitude: 8848.86 },
    { latitude: -33.865143, longitude: 151.2099, altitude: 0 },
  ];
  for (const location of places) {
    for (const little of [true, false]) {
      const exif = buildTiff({ little, ifd0: [[0x010f, 2, 'Cam']] });
      assert.deepEqual(readFields(editFields(jpegWith(jpeg, exif), { location })).location, location);
    }
  }
});

test('ten thousand damaged EXIF blocks: an error with a code or a valid file', { skip }, () => {
  let seed = 4242;
  const rnd = (n: number): number => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) % n;
  const plain = inputs.get('jpeg-none') ?? new Uint8Array();
  const kept: [string, Uint8Array][] = [];
  let refused = 0;
  for (let round = 0; round < 10000; round++) {
    const exif = sampleExif({ little: round % 2 === 0 });
    for (let i = 1 + rnd(5); i > 0; i--) exif[rnd(exif.length)] = rnd(256);
    const input = jpegWith(plain, rnd(5) === 0 ? exif.subarray(0, rnd(exif.length)) : exif);
    try {
      const output = editFields(input, round % 2 ? FULL : { author: 'A', location: null });
      assert.equal(readFields(output).author, round % 2 ? FULL.author : 'A');
      if (kept.length < 80 && round % 50 === 0) kept.push([`fuzz-${round}.jpg`, output]);
    } catch (error) {
      assert.ok(error instanceof ImageRecodeError, String(error));
      assert.equal(error.code, 'metadata-invalid');
      refused++;
    }
  }
  assert.ok(refused > 0 && refused < 10000, `${refused} refused`);
  for (const after of seen(kept)) assert.equal(after.error, undefined);
});

test('the public functions take a File and give one back with the same name and type', { skip }, async () => {
  for (const [base, type, name] of [['jpeg-both-II', 'image/jpeg', 'photo.JPG'], ['png-none', 'image/png', 'shot.png'], ['webp-exif-MM', 'image/webp', 'pic.webp']]) {
    const source = new File([inputs.get(base) as Uint8Array<ArrayBuffer>], name, { type });
    const { file } = await editMetadata(source, FULL);
    assert.equal(file.name, name);
    assert.equal(file.type, type);
    assert.deepEqual(await readMetadata(file), { ...(await readMetadata(source)), ...FULL });
  }
  const blob = new Blob([inputs.get('png-none') as Uint8Array<ArrayBuffer>]);
  assert.equal((await editMetadata(blob, { author: 'A' })).file.name, 'image.png');
  await assert.rejects(editMetadata(new Blob([new Uint8Array(40)]), { author: 'A' }), { code: 'unsupported-format' });
  await assert.rejects(readMetadata(new Blob([])), { code: 'unsupported-format' });
});

test('webpmux and webpinfo accept edited WebP files and return the same EXIF', { skip }, () => {
  for (const base of ['webp-none', 'webp-alpha-none', 'webp-lossless-none', 'webp-both-II', 'webp-both-MM']) {
    const output = editFields(inputs.get(base) ?? new Uint8Array(), FULL);
    writeFileSync(path('mux.webp'), output);
    execFileSync('webpinfo', ['-quiet', path('mux.webp')], { stdio: 'pipe' });
    execFileSync('webpmux', ['-get', 'exif', path('mux.webp'), '-o', path('mux.exif')], { stdio: 'pipe' });
    assert.deepEqual(new Uint8Array(readFileSync(path('mux.exif'))), readBlocks(output)?.exif, base);
    // The image chunks decode to the same pixels as before.
    const decode = (file: string, bytes: Uint8Array): Buffer => {
      writeFileSync(path(file), bytes);
      execFileSync('dwebp', ['-quiet', path(file), '-pam', '-o', path(`${file}.pam`)], { stdio: 'pipe' });
      return readFileSync(path(`${file}.pam`));
    };
    assert.deepEqual(decode('after.webp', output), decode('before.webp', inputs.get(base) ?? new Uint8Array()), base);
    const cleared = editFields(output, { author: null, description: null, copyright: null, takenAt: null, location: null });
    writeFileSync(path('mux2.webp'), cleared);
    execFileSync('webpinfo', ['-quiet', path('mux2.webp')], { stdio: 'pipe' });
  }
});

test('a file that already has a small EXIF block, as Safari and macOS write: set, then remove everything', { skip }, () => {
  // What the macOS image writer puts into every JPEG and PNG: an Exif directory with the colour space and the size.
  const system = (little: boolean): Uint8Array =>
    buildTiff({ little, ifd0: [[0x8769, 4, { ifd: [[0xa001, 3, [1]], [0xa002, 4, [48]], [0xa003, 4, [36]]] }]] });
  const none = { author: null, description: null, copyright: null, takenAt: null, location: null };
  const files: [string, Uint8Array][] = [];
  for (const little of [false, true]) {
    for (const [format, plain] of [['jpg', inputs.get('jpeg-none')], ['png', inputs.get('png-none')]] as const) {
      const name = `system-${little ? 'II' : 'MM'}.${format}`;
      const base = plain ?? new Uint8Array();
      const input = format === 'jpg' ? jpegWith(base, system(little)) : pngWith(base, system(little));
      assert.deepEqual(readFields(input), {}, name);
      const full = editFields(input, FULL);
      const back = editFields(full, none);
      assert.deepEqual(readFields(full), FULL, name);
      assert.deepEqual(readFields(back), {}, `${name}: no field is read after removing all`);
      assert.deepEqual(imageData(full), imageData(input), `${name}: image bytes after the edit`);
      assert.deepEqual(imageData(back), imageData(input), `${name}: image bytes after the removal`);
      for (const text of [FULL.author, FULL.description, FULL.copyright, '2021:12:31 23:59:58', '+03:00'] as string[]) {
        assert.ok(has(full, text) && !has(back, text), `${name}: "${text}" must be written and then gone`);
      }
      assert.ok(back.length < full.length, `${name}: the block shrinks again (${full.length} -> ${back.length})`);
      // Removing what is not there leaves a file with EXIF exactly as it was.
      assert.deepEqual(editFields(input, none), input, `${name}: nothing to remove`);
      files.push([`in-${name}`, input], [`full-${name}`, full], [`back-${name}`, back]);
    }
  }
  const seenFiles = seen(files);
  for (let i = 0; i < seenFiles.length; i += 3) {
    const [input, full, back] = seenFiles.slice(i, i + 3);
    const name = files[i][0];
    for (const file of [input, full, back]) {
      assert.equal(file.error, undefined, name);
      assert.deepEqual(
        { space: file.exif['40961'], width: file.exif['40962'], height: file.exif['40963'] },
        { space: '1', width: '48', height: '36' },
        `${name}: the tags that were there stay`,
      );
      assert.equal(file.pixels, input.pixels, name);
      assert.equal(file.byteOrder, input.byteOrder, name);
    }
    assert.equal(full.ifd0['315'], FULL.author, name);
    assert.deepEqual(Object.keys(back.ifd0), ['34665'], `${name}: only the Exif pointer is left in the main directory`);
    assert.deepEqual(Object.keys(back.exif).sort(), ['40961', '40962', '40963'], name);
    assert.deepEqual(back.gps, {}, name);
  }
});
