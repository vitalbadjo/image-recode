// JPEG files with more than one picture (a multi-picture index, MPF): HDR
// photos with a gain map, cameras with a second view. Built here by hand.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MetadataError, editMetadata, inspectMetadata, listMetadata, readMetadata, stripMetadata } from '../src/image/index.ts';
import { JPEG_SCAN, ascii, concat, has, segment } from './files.ts';

const le = (n: number, size: number): number[] => Array.from({ length: size }, (_, i) => (n >> (8 * i)) & 255);
const be = (n: number, size: number): number[] => Array.from({ length: size }, (_, i) => (n >> (8 * (size - 1 - i))) & 255);

/** EXIF with Artist and a GPS latitude reference, little-endian. */
const exif = (artist: string): Uint8Array => {
  const name = ascii(`${artist}\0`.padEnd(8, '\0'));
  const out = [0x49, 0x49, 42, 0, 8, 0, 0, 0, ...le(2, 2), ...le(0x013b, 2), ...le(2, 2), ...le(8, 4), ...le(38, 4), ...le(0x8825, 2), ...le(4, 2), ...le(1, 4), ...le(46, 4), ...le(0, 4)];
  out.push(...name, ...le(1, 2), ...le(1, 2), ...le(2, 2), ...le(2, 4), ...ascii('N\0'), 0, 0, ...le(0, 4));
  return concat(ascii('Exif\0\0'), Uint8Array.from(out));
};
const xmp = (inside: string): Uint8Array =>
  concat(
    ascii('http://ns.adobe.com/xap/1.0/\0'),
    ascii(`<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:exif="http://ns.adobe.com/exif/1.0/" ${inside}</rdf:Description></rdf:RDF></x:xmpmeta>`),
  );
const GAIN_XMP = xmp('hdrgm:Version="1.0" hdrgm:GainMapMax="2.5" exif:GPSLatitude="51,30.0N"><dc:creator><rdf:Seq><rdf:li>Ann</rdf:li></rdf:Seq></dc:creator>');
const MAIN_XMP = xmp('hdrgm:Version="1.0"><dc:creator><rdf:Seq><rdf:li>Ann</rdf:li></rdf:Seq></dc:creator>');

/** Two pictures: the first with EXIF, XMP and the index, the second with EXIF, XMP, a comment, APP13 and an ICC APP2. */
function mpo(index: { offset?: number; size?: number; order?: 'II' | 'MM' } = {}): Uint8Array {
  const second = concat(
    Uint8Array.of(0xff, 0xd8),
    segment(0xe1, exif('Bob')),
    segment(0xe1, GAIN_XMP),
    segment(0xfe, ascii('a comment from the camera')),
    segment(0xed, ascii('Photoshop 3.0\0stuff')),
    segment(0xe2, ascii('ICC_PROFILE\0kept')),
    segment(0xdb, new Uint8Array(65)),
    JPEG_SCAN,
  );
  const build = (secondAt: number): Uint8Array => {
    const order = index.order ?? 'MM';
    const n = order === 'II' ? le : be;
    // TIFF header, IFD with one entry (0xB002), then two 16-byte entries.
    const tiff = [...ascii(order), ...n(42, 2), ...n(8, 4), ...n(1, 2), ...n(0xb002, 2), ...n(7, 2), ...n(32, 4), ...n(26, 4), ...n(0, 4)];
    tiff.push(...n(0x30000, 4), ...n(0, 4), ...n(0, 4), ...n(0, 2), ...n(0, 2));
    tiff.push(...n(0, 4), ...n(index.size ?? second.length, 4), ...n(index.offset ?? secondAt, 4), ...n(0, 2), ...n(0, 2));
    const head = concat(
      Uint8Array.of(0xff, 0xd8),
      segment(0xe1, exif('Ann')),
      segment(0xe1, MAIN_XMP),
      segment(0xe2, concat(ascii('MPF\0'), Uint8Array.from(tiff))),
    );
    // The index counts from the TIFF header inside the MPF segment.
    const tiffAt = head.length - tiff.length;
    const first = concat(head, segment(0xdb, new Uint8Array(65)), JPEG_SCAN);
    return first.length - tiffAt === secondAt ? concat(first, second) : build(first.length - tiffAt);
  };
  return build(0);
}

const file = (bytes: Uint8Array): File => new File([bytes as Uint8Array<ArrayBuffer>], 'hdr.jpg');
const bytesOf = async (blob: Blob): Promise<Uint8Array> => new Uint8Array(await blob.arrayBuffer());
const secondOf = (bytes: Uint8Array): Uint8Array => bytes.subarray(Buffer.from(bytes).lastIndexOf(Buffer.from([0xff, 0xd8])));

test('MPF: listMetadata shows the second picture; stripMetadata empties it and keeps the index right', async () => {
  const original = mpo();
  const names = (await listMetadata(file(original))).map((e) => e.name);
  assert.ok(names.filter((n) => n === 'Artist').length === 2, names.join());
  assert.ok(names.includes('Comment') && names.includes('exif:GPSLatitude'));
  assert.equal(names.some((n) => n.startsWith('hdrgm:')), false, 'the gain-map properties are kept, so not listed');

  const stripped = await bytesOf((await stripMetadata(file(original))).file);
  const second = secondOf(stripped);
  // The second picture is where the index says, with the same length.
  assert.equal(second.length, secondOf(original).length);
  assert.equal(has(second, 'Bob'), false);
  assert.equal(has(second, 'a comment'), false);
  assert.equal(has(second, 'stuff'), false);
  assert.equal(has(second, 'Ann'), false);
  assert.equal(has(second, '51,30'), false);
  assert.ok(has(second, 'ICC_PROFILE\0kept'), 'APP2 stays');
  assert.ok(has(second, 'hdrgm:GainMapMax="2.5"'), 'the gain map keeps its properties');
  assert.ok(has(stripped, 'hdrgm:Version="1.0"'), 'the first picture keeps its gain-map version');
  assert.equal(has(stripped, 'Ann'), false);
  assert.deepEqual(await listMetadata(file(stripped)), []);
  assert.deepEqual(await bytesOf((await stripMetadata(file(stripped))).file), stripped);
});

test('MPF: editing the place removes it from the second picture too', async () => {
  const original = mpo();
  const { file: edited } = await editMetadata(file(original), { location: { latitude: 1, longitude: 2 } });
  const out = await bytesOf(edited);
  const second = secondOf(out);
  assert.equal(second.length, secondOf(original).length);
  assert.equal(has(second, '51,30'), false, 'XMP place of the second picture');
  const list = await listMetadata(edited);
  assert.equal(list.filter((e) => e.name === 'GPSLatitudeRef').length, 1, 'only the new place of the first picture');
  assert.ok(has(second, 'Bob'), 'the rest of the second picture stays');
  assert.equal((await readMetadata(edited)).location?.latitude, 1);
  // Other edits leave the second picture alone.
  const { file: author } = await editMetadata(file(original), { author: 'Zed' });
  assert.deepEqual(secondOf(await bytesOf(author)), secondOf(original));
});

test('MPF: a damaged index is an error, not a clean file', async () => {
  for (const bad of [mpo({ offset: 999999 }), mpo({ size: 999999 }), mpo({ offset: 3 })]) {
    for (const run of [stripMetadata(file(bad)), editMetadata(file(bad), { location: null })]) {
      await assert.rejects(run, (error) => error instanceof MetadataError && error.code === 'damaged');
    }
    assert.ok((await listMetadata(file(bad))).some((e) => e.name === 'Damaged multi-picture index'));
    const seen = await inspectMetadata(file(bad));
    assert.equal(seen.editable, true, 'other fields can still be edited');
  }
  // Little-endian indexes are read too.
  assert.deepEqual(await listMetadata((await stripMetadata(file(mpo({ order: 'II' })))).file), []);
});
