// listMetadata, and the promise that ties it to stripMetadata: what
// stripMetadata removes is listed, and after it only the orientation is.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { MetadataError, editMetadata, listMetadata, readMetadata, stripMetadata, type MetadataEntry } from '../src/image/index.ts';
import { buildTiff, sampleExif, sampleXmp } from '../../image-recode/test/fixtures/tiff.js';
import { ascii, bytesOf, chunk, concat, file, gif, jpeg, jpegCredentials, png, segment, webp } from './files.ts';

const be16 = (n: number): Uint8Array => Uint8Array.of(n >> 8, n & 255);
const be32 = (n: number): Uint8Array => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const utf16 = (text: string, little: boolean): Uint8Array =>
  Uint8Array.from([...text].flatMap((c) => (little ? [c.charCodeAt(0), 0] : [0, c.charCodeAt(0)])));
const exifSegment = (tiff: Uint8Array): Uint8Array => segment(0xe1, concat(ascii('Exif\0\0'), tiff));
const xmpSegment = (xmp: Uint8Array): Uint8Array => segment(0xe1, concat(ascii('http://ns.adobe.com/xap/1.0/\0'), xmp));
const photoshop = (...resources: [number, Uint8Array][]): Uint8Array =>
  segment(0xed, concat(ascii('Photoshop 3.0\0'), ...resources.map(([id, data]) => concat(ascii('8BIM'), be16(id), Uint8Array.of(0, 0), be32(data.length), data, new Uint8Array(data.length & 1)))));
const dataSet = (set: number, text: string): Uint8Array => concat(Uint8Array.of(0x1c, 2, set), be16(text.length), ascii(text));
const SCAN = concat(segment(0xda, new Uint8Array(10)), Uint8Array.of(1, 2, 3, 0xff, 0, 4));

/** EXIF with what identifies a camera and a person: the kinds the list has to show. */
function personalExif(little: boolean): Uint8Array {
  return buildTiff({
    little,
    ifd0: [
      [0x010f, 2, 'TestCam'],
      [0x0110, 2, 'Model T'],
      [0x0112, 3, [6]],
      [0x0131, 2, 'Editor 9'],
      [0x013b, 2, 'Ada Lovelace'],
      [0x9c9d, 1, concat(utf16('Ada L', true), new Uint8Array(2))],
      [0x8769, 4, {
        ifd: [
          [0x829d, 5, [[28, 10]]],
          [0x9003, 2, '2024:05:06 07:08:09'],
          [0x9011, 2, '+02:00'],
          [0x920a, 5, [[50, 1]]],
          [0x9286, 7, concat(ascii('UNICODE\0'), utf16('Hello from UserComment', little))],
          [0x927c, 7, ascii('MAKERNOTE-SECRET'.padEnd(40, '.'))],
          [0xa430, 2, 'Owner Name'],
          [0xa431, 2, 'BODY-12345'],
          [0xa433, 2, 'LensCo'],
          [0xa434, 2, 'LensCo 50mm F1.8'],
          [0xa435, 2, 'LENS-678'],
        ],
      }],
      [0x8825, 4, {
        ifd: [
          [0x0001, 2, 'S'],
          [0x0002, 5, [[33, 1], [51, 1], [3600, 100]]],
          [0x0003, 2, 'W'],
          [0x0004, 5, [[70, 1], [30, 1], [0, 1]]],
          [0x0005, 1, [1]],
          [0x0006, 5, [[5, 2]]],
          [0x0007, 5, [[7, 1], [8, 1], [9, 1]]],
        ],
      }],
    ],
    ifd1: [[0x0103, 3, [6]], [0x0201, 4, { blob: Uint8Array.of(0xff, 0xd8, 1, 2, 3, 4, 0xff, 0xd9) }], [0x0202, 4, [8]]],
  });
}

const EXTENSION = (text: string): Uint8Array =>
  segment(0xe1, concat(ascii('http://ns.adobe.com/xmp/extension/\0'), ascii('0123456789ABCDEF0123456789ABCDEF'), be32(text.length), be32(0), ascii(text)));

const richJpeg = (little = true): Uint8Array =>
  concat(
    jpeg(
      exifSegment(personalExif(little)),
      xmpSegment(sampleXmp()),
      EXTENSION('Extended part one'),
      EXTENSION('Extended part two'),
      photoshop([0x0404, concat(dataSet(80, 'Iptc Author'), dataSet(90, 'Iptc City'), dataSet(120, 'A caption'))], [0x040c, new Uint8Array(30)]),
      segment(0xfe, ascii('A comment\0')),
      segment(0xec, concat(ascii('Ducky\0'), new Uint8Array(6))),
      segment(0xe0, concat(ascii('JFXX\0'), Uint8Array.of(0x13, 1, 1, 9, 9, 9))),
      jpegCredentials(),
    ),
    ascii('VIDEO-OF-A-MOTION-PHOTO'),
  );

/** A multi-picture JPEG: what stands behind the index is blanked, not removed, and the second picture after the end stays. */
const multiPicture = (): Uint8Array =>
  concat(
    Uint8Array.of(0xff, 0xd8),
    segment(0xe2, concat(ascii('MPF\0'), Uint8Array.of(0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x02, 0xb0, 7, 0, 16, 0, 0, 0, 26, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0))),
    exifSegment(sampleExif()),
    segment(0xfe, ascii('behind the index')),
    segment(0xfe, new Uint8Array(12)),
    segment(0xdb, new Uint8Array(65)),
    SCAN,
    segment(0xe5, ascii('between the scans')),
    SCAN,
    Uint8Array.of(0xff, 0xd9),
    Uint8Array.of(0xff, 0xd8, 0xff, 0xd9),
  );

/** Two scans with a comment between them, then data after the end. */
const betweenScans = (): Uint8Array =>
  concat(Uint8Array.of(0xff, 0xd8), segment(0xdb, new Uint8Array(65)), SCAN, segment(0xfe, ascii('between')), SCAN, Uint8Array.of(0xff, 0xd9), ascii('TAIL'));

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex').replace(/(.{72})/g, '$1\n');
const RAW_EXIF = concat(ascii('Exif\0\0'), buildTiff({ ifd0: [[0x010f, 2, 'RawProfileCam']] }));

const richPng = (): Uint8Array =>
  concat(
    png(
      chunk('tEXt', ascii('parameters\0a lighthouse at dusk, oil painting\nSteps: 30, Sampler: Euler a, Seed: 42')),
      chunk('zTXt', concat(ascii('prompt\0\0'), deflateSync(ascii('{"3":{"class_type":"KSampler","inputs":{"seed":42}}}')))),
      chunk('iTXt', concat(ascii('workflow\0\x01\0\0\0'), deflateSync(Buffer.from('{"nodes":[{"type":"CLIPTextEncode"}]}')))),
      chunk('iTXt', concat(ascii('Description\0\0\0en\0\0'), new TextEncoder().encode('Café at night'))),
      chunk('iTXt', concat(ascii('XML:com.adobe.xmp\0\x01\0\0\0'), deflateSync(sampleXmp()))),
      chunk('zTXt', concat(ascii('Raw profile type exif\0\0'), deflateSync(ascii(`\nexif\n${String(RAW_EXIF.length).padStart(8)}\n${hex(RAW_EXIF)}\n`)))),
      chunk('eXIf', sampleExif({ orientation: 3 })),
      chunk('caBX', ascii('jumb....c2pa')),
      chunk('tIME', Uint8Array.of(7, 232, 5, 6, 7, 8, 9)),
      chunk('prVt', ascii('a private chunk')),
    ),
    ascii('APPENDED'),
  );

const richWebp = (): Uint8Array => {
  const bytes = webp(['EXIF', personalExif(true)], ['XMP ', sampleXmp()], ['C2PA', ascii('jumb....c2pa')], ['prVt', ascii('private')]);
  return concat(bytes, Uint8Array.of(1, 2, 3));
};

/** Files without metadata, with the orientation alone, and with damaged metadata. */
const SAMPLES: [string, () => Uint8Array][] = [
  ['jpeg, everything', () => richJpeg(true)],
  ['jpeg, big-endian EXIF', () => richJpeg(false)],
  ['jpeg, multi-picture', multiPicture],
  ['jpeg, segments between the scans', betweenScans],
  ['jpeg, no metadata', () => jpeg()],
  ['jpeg, orientation alone', () => jpeg(exifSegment(buildTiff({ ifd0: [[0x0112, 3, [8]]] })))],
  ['jpeg, upright orientation', () => jpeg(exifSegment(buildTiff({ ifd0: [[0x0112, 3, [1]]] })))],
  ['jpeg, damaged EXIF', () => jpeg(exifSegment(ascii('not a tiff block')))],
  ['jpeg, empty EXIF directory', () => jpeg(exifSegment(buildTiff({ ifd0: [] })))],
  ['jpeg, XMP without properties', () => jpeg(xmpSegment(ascii('<x:xmpmeta><rdf:RDF><rdf:Description/></rdf:RDF></x:xmpmeta>')))],
  ['jpeg, damaged Photoshop block', () => jpeg(segment(0xed, concat(ascii('Photoshop 3.0\0'), ascii('8BIM\x04\x04'))))],
  ['png, everything', richPng],
  ['png, no metadata', () => png()],
  ['png, orientation alone', () => png(chunk('eXIf', buildTiff({ little: false, ifd0: [[0x0112, 3, [6]]] })))],
  ['png, damaged compressed text', () => png(chunk('zTXt', concat(ascii('Comment\0\0'), ascii('not zlib'))))],
  ['webp, everything', richWebp],
  ['webp, no metadata', () => webp()],
  ['webp, orientation alone', () => webp(['EXIF', buildTiff({ ifd0: [[0x0112, 3, [5]]] })])],
];

const ORIENTATION = (entry: MetadataEntry): boolean => entry.source === 'exif' && entry.name === 'Orientation';

/**
 * Whether stripMetadata took anything away. For JPEG and PNG any change of
 * the bytes; a WebP is always rebuilt, so there the chunks are compared
 * (without the flags of VP8X and the padding), and bytes left after them count.
 */
function removed(before: Uint8Array, after: Uint8Array): boolean {
  if (before[0] !== 0x52) return Buffer.compare(before, after) !== 0;
  const chunks = (bytes: Uint8Array): { list: string[]; rest: number } => {
    const list: string[] = [];
    let at = 12;
    while (at + 8 <= bytes.length) {
      const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(at + 4, true);
      const tag = Buffer.from(bytes.subarray(at, at + 4)).toString('latin1');
      const data = Buffer.from(bytes.subarray(at + 8, at + 8 + size));
      if (tag === 'VP8X') data[0] &= ~0x0c;
      list.push(tag + data.toString('hex'));
      at += 8 + size + (size & 1);
    }
    return { list, rest: Math.max(0, bytes.length - at) };
  };
  const [a, b] = [chunks(before), chunks(after)];
  return a.rest > 0 || a.list.join() !== b.list.join();
}

/** The two promises, for one file. Returns the list. */
async function promise(bytes: Uint8Array, label: string): Promise<MetadataEntry[]> {
  const entries = await listMetadata(file(bytes, 'x'));
  let stripped: Uint8Array;
  try {
    stripped = await bytesOf((await stripMetadata(file(bytes, 'x'))).file);
  } catch (error) {
    // A file that stripMetadata refuses: the list only has to not throw.
    assert.ok(error instanceof MetadataError, `${label}: ${String(error)}`);
    return entries;
  }
  const gone = removed(bytes, stripped);
  if (gone) assert.ok(entries.length > 0, `${label}: stripMetadata removes something, the list is empty`);
  if (entries.some((e) => !ORIENTATION(e))) assert.ok(gone, `${label}: listed, but stripMetadata keeps it: ${JSON.stringify(entries.filter((e) => !ORIENTATION(e)).slice(0, 3))}`);
  const left = await listMetadata(file(stripped, 'x'));
  assert.ok(left.every(ORIENTATION), `${label}: after stripMetadata: ${JSON.stringify(left.slice(0, 3))}`);
  return entries;
}

const find = (entries: MetadataEntry[], name: string, source?: string): MetadataEntry => {
  const entry = entries.find((e) => e.name === name && (!source || e.source === source));
  assert.ok(entry, `no ${name} in ${entries.map((e) => e.name).join(', ')}`);
  return entry;
};

test('a JPEG: camera, lens, serial numbers, people, dates, exposure, place, comments, thumbnail, maker note', async () => {
  for (const little of [true, false]) {
    const entries = await listMetadata(file(richJpeg(little), 'a.jpg'));
    const value = (name: string): string | undefined => find(entries, name).value;
    assert.equal(value('Make'), 'TestCam');
    assert.equal(value('Model'), 'Model T');
    assert.equal(value('Software'), 'Editor 9');
    assert.equal(value('Artist'), 'Ada Lovelace');
    assert.equal(value('XPAuthor'), 'Ada L');
    assert.equal(value('CameraOwnerName'), 'Owner Name');
    assert.equal(value('BodySerialNumber'), 'BODY-12345');
    assert.equal(value('LensMake'), 'LensCo');
    assert.equal(value('LensModel'), 'LensCo 50mm F1.8');
    assert.equal(value('LensSerialNumber'), 'LENS-678');
    assert.equal(value('DateTimeOriginal'), '2024:05:06 07:08:09');
    assert.equal(value('OffsetTimeOriginal'), '+02:00');
    assert.equal(value('FNumber'), '2.8');
    assert.equal(value('FocalLength'), '50');
    assert.equal(value('Orientation'), '6');
    // UTF-16 in either byte order.
    assert.equal(value('UserComment'), 'Hello from UserComment');
    assert.equal(value('GPSLatitude'), '-33.86');
    assert.equal(value('GPSLongitude'), '-70.5');
    assert.equal(value('GPSAltitude'), '-2.5');
    assert.equal(value('GPSTimeStamp'), '07:08:09');
    assert.deepEqual(find(entries, 'MakerNote'), { source: 'exif', name: 'MakerNote', size: 40 });
    assert.deepEqual(find(entries, 'Thumbnail'), { source: 'exif', name: 'Thumbnail', size: 8 });
    assert.equal(find(entries, 'dc:creator', 'xmp').value, 'Ann Author');
    assert.equal(find(entries, 'photoshop:City', 'xmp').value, 'Testville');
    assert.equal(find(entries, 'Extended XMP').size, 2 * (35 + 40 + 17));
    assert.equal(find(entries, 'By-line', 'iptc').value, 'Iptc Author');
    assert.equal(find(entries, 'City', 'iptc').value, 'Iptc City');
    assert.equal(find(entries, 'Caption-Abstract', 'iptc').value, 'A caption');
    assert.deepEqual(find(entries, 'Photoshop thumbnail'), { source: 'other', name: 'Photoshop thumbnail', size: 30 });
    assert.deepEqual(find(entries, 'Comment'), { source: 'comment', name: 'Comment', value: 'A comment', size: 10 });
    assert.equal(find(entries, 'APP12 Ducky').source, 'other');
    assert.equal(find(entries, 'JFIF thumbnail').source, 'other');
    assert.equal(find(entries, 'Content Credentials').source, 'content-credentials');
    assert.deepEqual(entries.at(-1), { source: 'other', name: 'Data after the image', size: 23 });
    // Structure is not listed: the pointers to the Exif and GPS directories.
    assert.equal(entries.some((e) => e.name === 'ExifIFD' || e.name === 'GPSInfo'), false);
  }
});

test('a PNG: texts with the prompts of image generators, compressed or not, XMP, EXIF, ImageMagick profiles', async () => {
  const entries = await listMetadata(file(richPng(), 'a.png'));
  assert.deepEqual(find(entries, 'parameters'), {
    source: 'png-text',
    name: 'parameters',
    value: 'a lighthouse at dusk, oil painting\nSteps: 30, Sampler: Euler a, Seed: 42',
    size: 83,
  });
  assert.equal(find(entries, 'prompt').value, '{"3":{"class_type":"KSampler","inputs":{"seed":42}}}');
  assert.equal(find(entries, 'workflow').value, '{"nodes":[{"type":"CLIPTextEncode"}]}');
  assert.equal(find(entries, 'Description').value, 'Café at night');
  assert.equal(find(entries, 'dc:creator', 'xmp').value, 'Ann Author');
  assert.equal(find(entries, 'Make', 'exif').value, 'RawProfileCam');
  assert.equal(entries.filter((e) => e.name === 'Make').length, 2);
  assert.equal(find(entries, 'Orientation').value, '3');
  assert.equal(find(entries, 'Content Credentials').source, 'content-credentials');
  assert.equal(find(entries, 'tIME').value, '2024-05-06T07:08:09Z');
  assert.deepEqual(find(entries, 'prVt'), { source: 'other', name: 'prVt', size: 15 });
  assert.deepEqual(entries.at(-1), { source: 'other', name: 'Data after the image', size: 8 });
});

test('a WebP: EXIF, XMP, Content Credentials, unknown chunks and bytes after them', async () => {
  const entries = await listMetadata(file(richWebp(), 'a.webp'));
  assert.equal(find(entries, 'BodySerialNumber').value, 'BODY-12345');
  assert.equal(find(entries, 'dc:creator').value, 'Ann Author');
  assert.equal(find(entries, 'Content Credentials').source, 'content-credentials');
  assert.deepEqual(find(entries, 'prVt'), { source: 'other', name: 'prVt', size: 7 });
  assert.deepEqual(entries.at(-1), { source: 'other', name: 'Data after the image', size: 3 });
});

test('what cannot be read is listed without a value but with its size; nothing throws', async () => {
  const damaged = await listMetadata(file(jpeg(exifSegment(ascii('not a tiff block'))), 'a.jpg'));
  assert.deepEqual(damaged, [{ source: 'exif', name: 'EXIF', size: 16 }]);
  // A tag whose value lies outside the block.
  const outside = Uint8Array.of(0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x0f, 0x01, 2, 0, 50, 0, 0, 0, 0xff, 0xff, 0, 0, 0, 0, 0, 0);
  assert.deepEqual(await listMetadata(file(jpeg(exifSegment(outside)), 'a.jpg')), [{ source: 'exif', name: 'Make', size: 50 }]);
  assert.deepEqual(await listMetadata(file(png(chunk('zTXt', concat(ascii('Comment\0\0'), ascii('not zlib')))), 'a.png')), [
    { source: 'png-text', name: 'Comment', size: 17 },
  ]);
  const photoshopBlock = await listMetadata(file(jpeg(segment(0xed, concat(ascii('Photoshop 3.0\0'), ascii('8BIM\x04\x04')))), 'a.jpg'));
  assert.deepEqual(photoshopBlock, [{ source: 'iptc', name: 'Photoshop', size: 6 }]);
  // A WebP cut short: stripMetadata refuses it, the list shows what can be read.
  const cut = richWebp().subarray(0, 200);
  assert.equal(find(await listMetadata(file(cut, 'a.webp')), 'Make').value, 'TestCam');
});

test('files of other formats and things that are not files are refused with the library error', async () => {
  for (const [source, code] of [
    [file(gif(), 'a.gif'), 'unsupported-format'],
    [file(new Uint8Array(0), 'empty'), 'unsupported-format'],
    ['/photo.jpg', 'invalid-value'],
  ] as const) {
    await assert.rejects(listMetadata(source as Blob), (error: unknown) => error instanceof MetadataError && error.code === code);
  }
});

test('the promise holds on every sample: stripMetadata removes only what is listed, and leaves only the orientation', async () => {
  for (const [label, make] of SAMPLES) await promise(make(), label);
  assert.deepEqual(await listMetadata(file(jpeg(), 'a.jpg')), []);
  assert.deepEqual(await listMetadata(file(png(), 'a.png')), []);
  assert.deepEqual(await listMetadata(file(webp(), 'a.webp')), []);
  // Behind the index nothing moves: blank segments are not listed, the second picture is not data after the image.
  const names = (await listMetadata(file(multiPicture(), 'a.jpg'))).map((e) => e.name);
  assert.deepEqual(names.filter((n) => n === 'Comment' || n.startsWith('APP') || n === 'Data after the image'), ['Comment', 'APP5 between the scans']);
  assert.deepEqual((await listMetadata(file(betweenScans(), 'a.jpg'))).map((e) => e.name), ['Comment', 'Data after the image']);
});

test('the promise holds on 3000 files damaged at random', async () => {
  const good = [richJpeg(), multiPicture(), betweenScans(), richPng(), richWebp(), await bytesOf((await editMetadata(file(jpeg(), 'a.jpg'), { author: 'Ada', location: { latitude: 1, longitude: 2 } })).file)];
  let seed = 20261227;
  const random = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000;
  let checked = 0;
  for (let run = 0; run < 3000; run++) {
    let bytes: Uint8Array = new Uint8Array(good[run % good.length]);
    // Keep the signature, so that every file is one this library handles.
    const at = (): number => 12 + Math.floor(random() * (bytes.length - 12));
    for (let flips = 1 + Math.floor(random() * 4); flips > 0; flips--) bytes[at()] = Math.floor(random() * 256);
    if (random() < 0.15) {
      const where = at();
      bytes = concat(bytes.subarray(0, where), Uint8Array.from({ length: 1 + Math.floor(random() * 16) }, () => Math.floor(random() * 256)), bytes.subarray(where));
    }
    if (random() < 0.3) bytes = bytes.subarray(0, at());
    await promise(bytes, `run ${run}`);
    checked++;
  }
  assert.equal(checked, 3000);
});

test('a compressed text that unpacks to far more than it takes is not unpacked: a zlib bomb', async () => {
  const bomb = deflateSync(Buffer.alloc(64 << 20), { level: 9 });
  const started = performance.now();
  const entries = await listMetadata(file(png(chunk('zTXt', concat(ascii('prompt\0\0'), bomb)), chunk('iTXt', concat(ascii('workflow\0\x01\0\0\0'), bomb))), 'a.png'));
  assert.deepEqual(entries, [
    { source: 'png-text', name: 'prompt', size: bomb.length + 8 },
    { source: 'png-text', name: 'workflow', size: bomb.length + 13 },
  ]);
  assert.ok(performance.now() - started < 5000, `took ${performance.now() - started} ms`);
  // Each text below the limit, all together above it: the last ones are not unpacked.
  const seven = deflateSync(Buffer.alloc(7 << 20, 0x61));
  const many = await listMetadata(file(png(...Array.from({ length: 6 }, (_, i) => chunk('zTXt', concat(ascii(`t${i}\0\0`), seven)))), 'a.png'));
  assert.deepEqual(many.map((e) => e.value?.length ?? 0), [7 << 20, 7 << 20, 7 << 20, 7 << 20, 0, 0]);
});

test('editMetadata: an edit that changes nothing gives the same bytes and no warning, in WebP as well', async () => {
  // A signed PNG without a place: removing the place changes nothing.
  const signedPng = png(chunk('caBX', ascii('jumb....c2pa')));
  const result = await editMetadata(file(signedPng, 'a.png'), { location: null });
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(await bytesOf(result.file), signedPng);
  for (const [format, bytes] of [
    ['jpeg', jpeg(jpegCredentials())],
    ['png', signedPng],
    ['webp', webp(['C2PA', ascii('jumb....c2pa')])],
  ] as const) {
    const edited = await bytesOf((await editMetadata(file(bytes, `a.${format}`), { author: 'Ada', description: 'A caption', location: { latitude: 1, longitude: 2 } })).file);
    const again = await editMetadata(file(edited, `a.${format}`), await readMetadata(file(edited, 'x')));
    assert.deepEqual(again.warnings, [], format);
    assert.deepEqual(await bytesOf(again.file), edited, format);
    const same = await editMetadata(file(edited, `a.${format}`), { author: 'Ada', copyright: null });
    assert.deepEqual([same.warnings, Buffer.compare(await bytesOf(same.file), edited)], [[], 0], format);
    // A real change still warns.
    assert.deepEqual((await editMetadata(file(edited, `a.${format}`), { author: 'Grace' })).warnings, ['content-credentials-broken'], format);
  }
  // A simple WebP with EXIF and XMP written by another tool stays as it is.
  const simple = webp(['EXIF', sampleExif({ orientation: 1 })], ['XMP ', sampleXmp({ orientation: 1 })]);
  const kept = await editMetadata(file(simple, 'a.webp'), { orientation: 1 });
  assert.deepEqual(await bytesOf(kept.file), simple);
});

// Pictures encoded by Pillow and libwebp, with their own metadata blocks.
const PIL = fileURLToPath(new URL('../../image-recode/test/metadata/pil.py', import.meta.url));
const tools = (() => {
  try {
    execFileSync('python3', ['-I', '-c', 'import PIL'], { stdio: 'pipe' });
    execFileSync('cwebp', ['-version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
})();
let dir = '';
before(() => {
  if (tools) dir = mkdtempSync(join(tmpdir(), 'edit-metadata-list-'));
});
after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('the promise holds on pictures encoded by Pillow and libwebp', { skip: tools ? false : 'Pillow or cwebp is not installed' }, async () => {
  const xmp = join(dir, 'xmp.bin');
  execFileSync('python3', ['-I', '-c', `import sys; open(sys.argv[1], 'wb').write(sys.argv[2].encode())`, xmp, new TextDecoder().decode(sampleXmp())]);
  let count = 0;
  for (const ext of ['jpg', 'png', 'webp']) {
    for (const [command, extra] of [['make', []], ['make-exif', []], ['make-icc', []], ['make-xmp', [xmp]]] as const) {
      if (command === 'make-xmp' && ext === 'jpg') continue;
      const path = join(dir, `${command}.${ext}`);
      execFileSync('python3', ['-I', PIL, command, path, '64', '48', ...extra], { stdio: 'pipe' });
      const bytes = new Uint8Array(readFileSync(path));
      const entries = await promise(bytes, `${command}.${ext}`);
      if (command === 'make-exif') assert.equal(find(entries, 'Orientation').value, '6', path);
      if (command === 'make-exif') assert.ok(entries.some((e) => e.name === 'GPSLatitude'), path);
      if (command === 'make-xmp') assert.equal(find(entries, 'dc:creator').value, 'Ann Author', path);
      if (command === 'make' || command === 'make-icc') assert.deepEqual(entries, [], path);
      count++;
    }
  }
  assert.equal(count, 11);
});
