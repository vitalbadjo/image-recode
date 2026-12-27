// Damaged and hostile files found by a review: each of these used to end in a
// raw error, a silently broken file, a huge allocation or old text left behind.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { ImageRecodeError } from '../../src/errors.ts';
import { editFields, readFields } from '../../src/metadata/edit.ts';
import { readExif } from '../../../edit-metadata/src/image/fields.ts';
import { transferMetadata } from '../../src/metadata/index.ts';
import { stripAll } from '../../src/metadata/strip.ts';
import { encodeWebp } from '../../src/webp/encode.ts';
import { makeImage } from '../fixtures/synthetic.ts';
import { buildTiff, sampleExif } from '../fixtures/tiff.js';

const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const concat = (...parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts));
const has = (bytes: Uint8Array, text: string): boolean => Buffer.from(bytes).includes(text);
const be32 = (n: number): Uint8Array => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const le32 = (n: number): Uint8Array => Uint8Array.of(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24);

const segment = (marker: number, data: Uint8Array): Uint8Array =>
  concat(Uint8Array.of(0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255), data);
const jpeg = (...segments: Uint8Array[]): Uint8Array =>
  concat(
    Uint8Array.of(0xff, 0xd8),
    ...segments,
    segment(0xdb, new Uint8Array(65)),
    segment(0xda, new Uint8Array(10)),
    new Uint8Array(40).fill(0x55),
    Uint8Array.of(0xff, 0xd9),
  );
const exifSegment = (tiff: Uint8Array): Uint8Array => segment(0xe1, concat(ascii('Exif\0\0'), tiff));
const xmpSegment = (xmp: Uint8Array): Uint8Array => segment(0xe1, concat(ascii('http://ns.adobe.com/xap/1.0/\0'), xmp));
const xmp = (inner: string): Uint8Array =>
  utf8(
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
      '<rdf:Description rdf:about="" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">' +
      `${inner}</rdf:Description></rdf:RDF></x:xmpmeta>`,
  );
const pngChunk = (type: string, data: Uint8Array): Uint8Array =>
  concat(be32(data.length), ascii(type), data, be32(crc32(concat(ascii(type), data))));
const png = (...chunks: Uint8Array[]): Uint8Array =>
  concat(
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    pngChunk('IHDR', Uint8Array.of(0, 0, 0, 4, 0, 0, 0, 4, 8, 6, 0, 0, 0)),
    ...chunks,
    pngChunk('IDAT', new Uint8Array(30).fill(9)),
    pngChunk('IEND', new Uint8Array(0)),
  );
const riff = (...chunks: [string, Uint8Array][]): Uint8Array => {
  const body = concat(
    ascii('WEBP'),
    ...chunks.map(([tag, data]) => concat(ascii(tag), le32(data.length), data, new Uint8Array(data.length & 1))),
  );
  return concat(ascii('RIFF'), le32(body.length), body);
};
const webp = encodeWebp(makeImage('scene', 20, 10));

/** The error code of a call; a failure that is not the library's own error fails the test. */
function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ImageRecodeError, `not the library's error: ${String(error)}`);
    return error.code;
  }
  return 'no error';
}

test('a WebP without image data or cut short is refused with the library error, never rewritten', () => {
  assert.equal(codeOf(() => editFields(riff(), { author: 'A' })), 'metadata-invalid');
  assert.equal(codeOf(() => stripAll(riff(['EXIF', sampleExif({ orientation: 6 })]))), 'metadata-invalid');
  for (const cut of [5, 40]) {
    const short = webp.subarray(0, webp.length - cut);
    assert.equal(codeOf(() => stripAll(short)), 'metadata-invalid', `strip, ${cut} bytes missing`);
    assert.equal(codeOf(() => editFields(short, { author: 'A' })), 'metadata-invalid', `edit, ${cut} bytes missing`);
  }
  // The whole file still works.
  assert.ok(has(stripAll(webp), 'VP8 '));
  assert.equal(readFields(editFields(webp, { author: 'A' })).author, 'A');
});

test('character references in XMP that name no character are kept as text', () => {
  const read = (text: string): string | undefined =>
    readFields(jpeg(xmpSegment(xmp(`<dc:creator><rdf:Seq><rdf:li>${text}</rdf:li></rdf:Seq></dc:creator>`)))).author;
  assert.equal(read('Ann &#x110000;'), 'Ann &#x110000;');
  assert.equal(read('Ann &#abc;'), 'Ann &#abc;');
  assert.equal(read('Ann &#99999999;'), 'Ann &#99999999;');
  assert.equal(read('Ann &#x41;&#66;&#x1F600; &amp; &lt;'), 'Ann AB\u{1F600} & <');
});

test('EXIF entries that all point at the same bytes are not multiplied when metadata is kept', () => {
  const entries = 1000;
  const blob = 1 << 20;
  const head = 8 + 2 + entries * 12 + 4;
  const tiff = new Uint8Array(head + blob);
  const view = new DataView(tiff.buffer);
  tiff.set(ascii('II'));
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, entries, true);
  for (let i = 0; i < entries; i++) {
    const at = 10 + i * 12;
    view.setUint16(at, 0xc000 + i, true);
    view.setUint16(at + 2, 7, true);
    view.setUint32(at + 4, blob, true);
    view.setUint32(at + 8, head, true);
  }
  const source = png(pngChunk('eXIf', tiff));
  const { bytes } = transferMetadata(source, webp, { gps: false, width: 20, height: 10 });
  assert.ok(bytes.length < source.length * 1.1, `${bytes.length} bytes from a source of ${source.length}`);
  // Honest values are still carried.
  const kept = transferMetadata(png(pngChunk('eXIf', sampleExif({ orientation: 6 }))), webp, { gps: false, width: 20, height: 10 });
  assert.ok(has(kept.bytes, 'EXIF'));
});

test('an XMP packet above 256 KB is left out with a warning and refused by the editor', () => {
  const big = xmp('<exif:GPSa>'.repeat(40000));
  assert.ok(big.length > 256 * 1024);
  const source = riff(['VP8X', new Uint8Array(10)], ...riffChunks(webp), ['XMP ', big]);
  const started = performance.now();
  const { bytes, warnings } = transferMetadata(source, webp, { gps: false, width: 20, height: 10 });
  assert.deepEqual(warnings, ['xmp-too-large']);
  assert.ok(!has(bytes, 'GPSa'));
  assert.equal(codeOf(() => editFields(source, { location: null })), 'metadata-too-large');
  assert.ok(performance.now() - started < 500, 'no long search through the packet');
  // Reading stays possible and cheap.
  assert.deepEqual(readFields(source), {});
});

/** The chunks of a simple WebP file, for building another one. */
function riffChunks(file: Uint8Array): [string, Uint8Array][] {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const chunks: [string, Uint8Array][] = [];
  for (let at = 12; at + 8 <= file.length; ) {
    const size = view.getUint32(at + 4, true);
    chunks.push([String.fromCharCode(...file.subarray(at, at + 4)), file.subarray(at + 8, at + 8 + size)]);
    at += 8 + size + (size & 1);
  }
  return chunks;
}

test('a long text that is not UTF-8 does not hide the other EXIF fields', () => {
  const long = new Uint8Array(300_000).fill(0xe9); // "é" in Latin-1, invalid as UTF-8
  const tiff = buildTiff({ ifd0: [[0x010e, 2, long], [0x0112, 3, [6]], [0x013b, 2, 'Ann'], [0x8298, 2, 'Ann 2024']] });
  const values = readExif(tiff);
  assert.equal(values.author, 'Ann');
  assert.equal(values.copyright, 'Ann 2024');
  assert.equal(values.orientation, 6);
  assert.equal(values.description?.length, 300_000);
});

/** Change the type of an entry in a little-endian EXIF block built by the fixture. */
function retype(tiff: Uint8Array, tag: number, from: number, to: number): void {
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  let changed = 0;
  for (let at = 0; at + 12 <= tiff.length; at += 2) {
    if (view.getUint16(at, true) === tag && view.getUint16(at + 2, true) === from) {
      view.setUint16(at + 2, to, true);
      changed++;
    }
  }
  assert.equal(changed, 1, `tag 0x${tag.toString(16)}`);
}

test('text stored with the UTF-8 type of Exif 3.0 is read, and wiped when it is replaced or removed', () => {
  const tiff = buildTiff({
    ifd0: [
      [0x010f, 2, 'Cam'],
      [0x013b, 2, 'OLD-ARTIST-SECRET'],
      [0x8825, 4, { ifd: [[0x0001, 2, 'N'], [0x0002, 5, [[44, 1], [49, 1], [1234, 100]]], [0x001b, 7, ascii('GPS-METHOD-SECRET')]] }],
    ],
  });
  retype(tiff, 0x013b, 2, 129);
  retype(tiff, 0x001b, 7, 129);
  const file = jpeg(exifSegment(tiff));
  assert.equal(readFields(file).author, 'OLD-ARTIST-SECRET');
  const edited = editFields(file, { author: 'New', location: null });
  assert.ok(!has(edited, 'OLD-ARTIST-SECRET'));
  assert.ok(!has(edited, 'GPS-METHOD-SECRET'));
  assert.equal(readFields(edited).author, 'New');
});

test('a value of an unknown type is not silently left in the file: the edit is refused', () => {
  const tiff = buildTiff({ ifd0: [[0x010f, 2, 'Cam'], [0x013b, 2, 'OLD-ARTIST-SECRET']] });
  retype(tiff, 0x013b, 2, 200);
  const file = jpeg(exifSegment(tiff));
  assert.equal(codeOf(() => editFields(file, { author: 'New' })), 'metadata-invalid');
  // Fields that do not touch it can still be edited.
  assert.equal(readFields(editFields(file, { copyright: 'C' })).copyright, 'C');
});

// --- A place that is stored a second time, where the editor does not write.

const GPS = '<exif:GPSLatitude>44,49.2056N</exif:GPSLatitude><exif:GPSLongitude>20,27.7201E</exif:GPSLongitude>';
const extension = (text: string): Uint8Array =>
  segment(
    0xe1,
    concat(ascii('http://ns.adobe.com/xmp/extension/\0'), ascii('0123456789ABCDEF0123456789ABCDEF'), be32(text.length), be32(0), utf8(text)),
  );

test('a second XMP packet in a JPEG goes when the first is edited', () => {
  const second = xmp('<exif:GPSLatitude>11,11.1111N</exif:GPSLatitude><exif:GPSLongitude>22,22.2222E</exif:GPSLongitude>');
  const file = jpeg(xmpSegment(xmp(GPS)), xmpSegment(second));
  const edited = editFields(file, { location: null });
  assert.ok(!has(edited, '44,49.2056N'));
  assert.ok(!has(edited, '11,11.1111N'));
  assert.equal(readFields(edited).location, undefined);
  // Any edit removes it, because nothing reads it and it would keep old values.
  assert.ok(!has(editFields(file, { author: 'A' }), '11,11.1111N'));
});

test('a place in the extended XMP of a JPEG: the place edit is refused, other edits and other extensions go through', () => {
  const withPlace = jpeg(xmpSegment(xmp(GPS)), extension('<x exif:GPSLatitude="33,33.3333N"/>'));
  assert.equal(codeOf(() => editFields(withPlace, { location: null })), 'metadata-invalid');
  assert.equal(codeOf(() => editFields(withPlace, { location: { latitude: 1, longitude: 2 } })), 'metadata-invalid');
  assert.equal(readFields(editFields(withPlace, { author: 'A' })).author, 'A');
  const pictureData = jpeg(xmpSegment(xmp(GPS)), extension('<x GDepth:Data="AAAA"/>'));
  const edited = editFields(pictureData, { location: null });
  assert.ok(!has(edited, '44,49.2056N'));
  assert.ok(has(edited, 'GDepth:Data'));
});

test('a PNG that keeps metadata in text chunks is refused, as one with compressed XMP is', () => {
  const packet = xmp(GPS);
  for (const [name, chunk] of [
    ['XMP in tEXt', pngChunk('tEXt', concat(ascii('XML:com.adobe.xmp\0'), packet))],
    ['XMP in zTXt', pngChunk('zTXt', concat(ascii('XML:com.adobe.xmp\0\0'), deflateSync(packet)))],
    ['raw profile xmp', pngChunk('zTXt', concat(ascii('Raw profile type xmp\0\0'), deflateSync(packet)))],
    ['raw profile exif', pngChunk('tEXt', ascii('Raw profile type exif\0\nexif\n      10\n45786966000049492a00\n'))],
    ['a second XMP chunk', concat(pngChunk('iTXt', concat(ascii('XML:com.adobe.xmp\0'), Uint8Array.of(0, 0, 0, 0), xmp(''))), pngChunk('iTXt', concat(ascii('XML:com.adobe.xmp\0'), Uint8Array.of(0, 0, 0, 0), packet)))],
  ] as const) {
    assert.equal(codeOf(() => editFields(png(chunk), { location: null })), 'metadata-invalid', name);
    // Removing everything still works and takes the chunk with it.
    assert.ok(!has(stripAll(png(chunk)), 'profile type') && !has(stripAll(png(chunk)), '44,49.2056N'), name);
  }
  // An ordinary comment is not metadata the editor has to worry about.
  const plain = png(pngChunk('tEXt', ascii('Comment\0made by hand')), pngChunk('iTXt', concat(ascii('XML:com.adobe.xmp\0'), Uint8Array.of(0, 0, 0, 0), packet)));
  const edited = editFields(plain, { location: null });
  assert.ok(!has(edited, '44,49.2056N'));
  assert.ok(has(edited, 'made by hand'));
});

test('XMP, IPTC and Photoshop data stored as tags inside EXIF go when the file is edited', () => {
  const tiff = buildTiff({
    ifd0: [
      [0x010f, 2, 'Cam'],
      [0x02bc, 1, utf8('<x exif:GPSLatitude="55,55.5555N"/>')],
      [0x83bb, 7, ascii('IPTC-CITY-SECRET')],
      [0x8649, 1, ascii('PHOTOSHOP-SECRET')],
    ],
  });
  const edited = editFields(jpeg(exifSegment(tiff)), { location: null });
  for (const old of ['55,55.5555N', 'IPTC-CITY-SECRET', 'PHOTOSHOP-SECRET']) assert.ok(!has(edited, old), old);
  assert.ok(has(edited, 'Cam'));
});

test('place properties are found under whatever prefix the packet gives their namespace', () => {
  const packet = utf8(
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
      '<rdf:Description rdf:about="" xmlns:ps="http://ns.adobe.com/photoshop/1.0/" xmlns:i.c-1="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/"' +
      ' xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xap="http://ns.adobe.com/xap/1.0/" ps:City="Belgrade" ps:Headline="Kept">' +
      '<i.c-1:Location>Old Town</i.c-1:Location><xap:Thumbnails><rdf:Alt><rdf:li>THUMB-PIXELS</rdf:li></rdf:Alt></xap:Thumbnails>' +
      '<dc:title>Kept too</dc:title></rdf:Description></rdf:RDF></x:xmpmeta>',
  );
  const file = jpeg(xmpSegment(packet));
  const edited = editFields(file, { location: null });
  assert.ok(!has(edited, 'Belgrade') && !has(edited, 'Old Town'));
  assert.ok(has(edited, 'ps:Headline="Kept"') && has(edited, 'Kept too'));
  // The same when metadata is carried to a converted file without the place.
  const { bytes } = transferMetadata(file, webp, { gps: false, width: 20, height: 10 });
  assert.ok(!has(bytes, 'Belgrade') && !has(bytes, 'Old Town') && !has(bytes, 'THUMB-PIXELS'));
  assert.ok(has(bytes, 'Kept too'));
  const kept = transferMetadata(file, webp, { gps: true, width: 20, height: 10 });
  assert.ok(has(kept.bytes, 'Belgrade') && has(kept.bytes, 'Old Town'));
});

// --- What stands behind or between the picture data.

test('stripMetadata cuts what follows the end of a JPEG or a PNG, and segments between the scans', () => {
  const trailer = ascii('MOTION-PHOTO-VIDEO-BYTES');
  // Two scans with stuffed 0xFF bytes and restart markers, a comment and EXIF between them.
  const scan = (fill: number): Uint8Array =>
    concat(segment(0xda, new Uint8Array(10)), Uint8Array.of(fill, 0xff, 0x00, fill, 0xff, 0xd0, fill, 0xff, 0x00, 0xd9, fill));
  const file = concat(
    Uint8Array.of(0xff, 0xd8),
    segment(0xe0, concat(ascii('JFIF\0'), new Uint8Array(9))),
    segment(0xdb, new Uint8Array(65)),
    scan(0x11),
    segment(0xfe, ascii('COMMENT-BETWEEN-SCANS')),
    exifSegment(sampleExif({ orientation: 1 })),
    segment(0xc4, Uint8Array.of(0, 0xff, 0xd9, 1, 2)), // a table whose bytes look like the end marker
    scan(0x22),
    Uint8Array.of(0xff, 0xd9),
    trailer,
  );
  const stripped = stripAll(file);
  assert.ok(!has(stripped, 'MOTION-PHOTO') && !has(stripped, 'COMMENT-BETWEEN') && !has(stripped, 'TestCam'));
  // Both scans and the table between them are still there, byte for byte, and the file ends with the end marker.
  const expected = concat(
    Uint8Array.of(0xff, 0xd8),
    segment(0xe0, concat(ascii('JFIF\0'), new Uint8Array(9))),
    segment(0xdb, new Uint8Array(65)),
    scan(0x11),
    segment(0xc4, Uint8Array.of(0, 0xff, 0xd9, 1, 2)),
    scan(0x22),
    Uint8Array.of(0xff, 0xd9),
  );
  assert.deepEqual(stripped, expected);

  // A multi-picture file keeps what follows: more pictures are stored there, at fixed distances.
  const multi = concat(
    Uint8Array.of(0xff, 0xd8),
    segment(0xe2, concat(ascii('MPF\0'), Uint8Array.of(0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x02, 0xb0, 7, 0, 16, 0, 0, 0, 26, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0))),
    scan(0x11),
    Uint8Array.of(0xff, 0xd9),
    trailer,
  );
  assert.deepEqual(stripAll(multi), multi);

  // A JPEG without an end marker is copied to its last byte, as before.
  const open = concat(Uint8Array.of(0xff, 0xd8), segment(0xdb, new Uint8Array(65)), scan(0x11));
  assert.deepEqual(stripAll(open), open);

  const picture = png(pngChunk('tEXt', ascii('Comment\0gone')));
  const strippedPng = stripAll(concat(picture, trailer));
  assert.ok(!has(strippedPng, 'MOTION-PHOTO') && !has(strippedPng, 'gone'));
  assert.deepEqual(strippedPng, png());
});

// --- What readMetadata returns can be given back to editMetadata.

test('dates that XMP writes without a time or without seconds are read in the form the editor takes', () => {
  const read = (date: string): string | undefined => readFields(jpeg(xmpSegment(xmp(`<exif:DateTimeOriginal>${date}</exif:DateTimeOriginal>`)))).takenAt;
  assert.equal(read('2024-05-06'), '2024-05-06T00:00:00');
  assert.equal(read('2024-05-06T07:08'), '2024-05-06T07:08:00');
  assert.equal(read('2024-05-06T07:08+02:00'), '2024-05-06T07:08:00+02:00');
  assert.equal(read('2024-05-06T07:08:09.5Z'), '2024-05-06T07:08:09.5Z');
  assert.equal(read('May 2024'), undefined);
  for (const date of ['2024-05-06', '2024-05-06T07:08', '2024-05-06T07:08:09+02:00']) {
    const file = jpeg(xmpSegment(xmp(`<exif:DateTimeOriginal>${date}</exif:DateTimeOriginal>`)));
    const values = readFields(file);
    assert.equal(readFields(editFields(file, values)).takenAt, values.takenAt, date);
  }
});

test('the fields read from a turned WebP can be saved back; a different orientation is still refused', () => {
  const file = riff(['VP8X', Uint8Array.of(8, 0, 0, 0, 19, 0, 0, 9, 0, 0)], ...riffChunks(webp), ['EXIF', sampleExif({ orientation: 6 })]);
  const values = readFields(file);
  assert.equal(values.orientation, 6);
  const edited = editFields(file, { ...values, author: 'New' });
  assert.equal(readFields(edited).author, 'New');
  assert.equal(readFields(edited).orientation, 6);
  assert.equal(editFields(file, { orientation: 6 }), file);
  assert.equal(codeOf(() => editFields(file, { orientation: 1 })), 'invalid-options');
  assert.equal(codeOf(() => editFields(file, { orientation: null })), 'invalid-options');
});
