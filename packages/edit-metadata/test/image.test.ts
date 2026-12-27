// The public entry, edit-metadata/image, as an application uses it. The
// byte-level behaviour of reading, editing and removing is covered by the
// tests of image-recode, which runs the same code.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  MetadataError,
  editMetadata,
  inspectMetadata,
  readMetadata,
  stripMetadata,
  type MetadataEdit,
  type MetadataErrorCode,
  type MetadataValues,
} from '../src/image/index.ts';
import { JPEG_SCAN, PNG_DATA, WEBP_DATA, ascii, bytesOf, chunk, concat, file, gif, has, jpeg, jpegCredentials, png, segment, webp } from './files.ts';

const VALUES: MetadataValues = {
  author: 'Ada Lovelace',
  description: 'Analytical engine, first sketch',
  copyright: '(c) 1843 Ada',
  takenAt: '2024-05-06T07:08:09+02:00',
  location: { latitude: 51.5007, longitude: -0.1246, altitude: 12.5 },
};

const SOURCES: [string, () => Uint8Array, string, Uint8Array][] = [
  ['jpeg', () => jpeg(), 'image/jpeg', JPEG_SCAN],
  ['png', () => png(), 'image/png', PNG_DATA],
  ['webp', () => webp(), 'image/webp', WEBP_DATA],
];

async function codeOf(run: () => Promise<unknown>): Promise<MetadataErrorCode | 'no error'> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof MetadataError, `not the library's error: ${String(error)}`);
    assert.equal(error.name, 'MetadataError');
    return error.code;
  }
  return 'no error';
}

test('this runs without a DOM', () => {
  assert.equal('document' in globalThis, false);
  assert.equal('window' in globalThis, false);
});

for (const [format, make, type, picture] of SOURCES) {
  test(`${format}: fields are written, read back and removed; the picture is copied byte for byte`, async () => {
    const source = file(make(), `photo.${format}`);
    assert.deepEqual(await readMetadata(source), {});

    const { file: edited, warnings } = await editMetadata(source, VALUES);
    assert.deepEqual(warnings, []);
    assert.equal(edited.name, `photo.${format}`);
    assert.equal(edited.type, type);
    assert.deepEqual(await readMetadata(edited), VALUES);
    const editedBytes = await bytesOf(edited);
    assert.ok(Buffer.from(editedBytes).includes(picture), 'the picture data is in the edited file as it was');

    const { file: changed } = await editMetadata(edited, { author: 'Charles Babbage', location: null });
    const changedBytes = await bytesOf(changed);
    const { location: _place, ...rest } = VALUES;
    assert.deepEqual(await readMetadata(changed), { ...rest, author: 'Charles Babbage' });
    assert.ok(!has(changedBytes, 'Ada Lovelace'), 'the old author is gone from the bytes');
    assert.ok(Buffer.from(changedBytes).includes(picture));

    const { file: stripped } = await stripMetadata(edited);
    const strippedBytes = await bytesOf(stripped);
    assert.deepEqual(await readMetadata(stripped), {});
    for (const text of ['Ada Lovelace', 'Analytical engine', '1843', '2024:05:06']) assert.ok(!has(strippedBytes, text), `${text} is gone`);
    assert.ok(Buffer.from(strippedBytes).includes(picture));
    assert.equal(stripped.name, `photo.${format}`);
    assert.equal(stripped.type, type);
  });

  test(`${format}: an empty edit gives the same bytes`, async () => {
    const bytes = make();
    const { file: same, warnings } = await editMetadata(file(bytes, 'a'), {});
    assert.deepEqual(await bytesOf(same), bytes);
    assert.deepEqual(warnings, []);
  });
}

test('errors carry one of five codes', async () => {
  const picture = file(jpeg(), 'a.jpg');
  assert.equal(await codeOf(() => readMetadata(file(gif(), 'a.gif'))), 'unsupported-format');
  assert.equal(await codeOf(() => editMetadata(file(gif(), 'a.gif'), { author: 'x' })), 'unsupported-format');
  assert.equal(await codeOf(() => stripMetadata(file(gif(), 'a.gif'))), 'unsupported-format');
  assert.equal(await codeOf(() => editMetadata(picture, { camera: 'x' } as MetadataEdit)), 'unsupported-field');
  assert.equal(await codeOf(() => editMetadata(file(webp(), 'a.webp'), { orientation: 6 })), 'unsupported-field');
  assert.equal(await codeOf(() => editMetadata(picture, { author: '' })), 'invalid-value');
  assert.equal(await codeOf(() => editMetadata(picture, { takenAt: 'yesterday' })), 'invalid-value');
  assert.equal(await codeOf(() => editMetadata(picture, { location: { latitude: 91, longitude: 0 } })), 'invalid-value');
  assert.equal(await codeOf(() => editMetadata(picture, null as unknown as MetadataEdit)), 'invalid-value');
  assert.equal(await codeOf(() => readMetadata('photo.jpg' as unknown as Blob)), 'invalid-value');
  assert.equal(await codeOf(() => inspectMetadata(new ArrayBuffer(8) as unknown as Blob)), 'invalid-value');
  assert.equal(await codeOf(() => editMetadata(picture, { description: 'x'.repeat(70000) })), 'too-large');
  const cut = webp().subarray(0, 24);
  assert.equal(await codeOf(() => editMetadata(file(cut, 'a.webp'), { author: 'x' })), 'damaged');
  assert.equal(await codeOf(() => stripMetadata(file(cut, 'a.webp'))), 'damaged');
  const brokenExif = jpeg(segment(0xe1, concat(ascii('Exif\0\0'), ascii('not a tiff block'))));
  assert.equal(await codeOf(() => editMetadata(file(brokenExif, 'a.jpg'), { author: 'x' })), 'damaged');
});

test('inspectMetadata describes a good file', async () => {
  const { file: edited } = await editMetadata(file(jpeg(), 'a.jpg'), VALUES);
  assert.deepEqual(await inspectMetadata(edited), { format: 'jpeg', editable: true, fields: VALUES, contentCredentials: false });
  assert.deepEqual(await inspectMetadata(file(png(), 'a.png')), { format: 'png', editable: true, fields: {}, contentCredentials: false });
  // The name and the type the file claims are not believed.
  assert.equal((await inspectMetadata(file(webp(), 'a.jpg', 'image/jpeg'))).format, 'webp');
});

test('inspectMetadata does not throw on a file of another format or a damaged one', async () => {
  assert.deepEqual(await inspectMetadata(file(gif(), 'a.gif')), {
    format: null,
    editable: false,
    reason: 'unsupported-format',
    fields: {},
    contentCredentials: false,
  });
  assert.deepEqual(await inspectMetadata(file(new Uint8Array(0), 'empty')), {
    format: null,
    editable: false,
    reason: 'unsupported-format',
    fields: {},
    contentCredentials: false,
  });
  const cut = await inspectMetadata(file(webp().subarray(0, 24), 'a.webp'));
  assert.deepEqual([cut.format, cut.editable, cut.reason], ['webp', false, 'damaged']);
  const brokenExif = await inspectMetadata(file(jpeg(segment(0xe1, concat(ascii('Exif\0\0'), ascii('not a tiff block')))), 'a.jpg'));
  assert.deepEqual([brokenExif.format, brokenExif.editable, brokenExif.reason, brokenExif.fields], ['jpeg', false, 'damaged', {}]);
  // Metadata in a text chunk cannot be edited: the old values would stay there.
  const hidden = await inspectMetadata(file(png(chunk('tEXt', concat(ascii('XML:com.adobe.xmp\0'), ascii('<x:xmpmeta/>')))), 'a.png'));
  assert.deepEqual([hidden.format, hidden.editable, hidden.reason], ['png', false, 'damaged']);
  const hugeXmp = jpeg(segment(0xe1, concat(ascii('http://ns.adobe.com/xap/1.0/\0'), ascii('<x:xmpmeta><rdf:RDF><rdf:Description/></rdf:RDF></x:xmpmeta>'))));
  assert.equal((await inspectMetadata(file(hugeXmp, 'a.jpg'))).editable, true);
});

test('inspectMetadata survives files damaged at random', async () => {
  const { file: edited } = await editMetadata(file(jpeg(), 'a.jpg'), VALUES);
  const good = [await bytesOf(edited), png(), webp(['EXIF', ascii('II*\0\x08\0\0\0\0\0\0\0\0\0')])];
  let seed = 20261226;
  const random = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000;
  for (let run = 0; run < 3000; run++) {
    const bytes = new Uint8Array(good[run % good.length]);
    for (let flips = 1 + Math.floor(random() * 4); flips > 0; flips--) bytes[Math.floor(random() * bytes.length)] = Math.floor(random() * 256);
    const cutAt = random() < 0.3 ? Math.floor(random() * bytes.length) : bytes.length;
    const seen = await inspectMetadata(file(bytes.subarray(0, cutAt), 'x'));
    assert.equal(typeof seen.editable, 'boolean');
    assert.equal(seen.editable, seen.reason === undefined);
    // What it calls editable, an edit of the text fields and the date accepts.
    if (seen.editable) {
      await editMetadata(file(bytes.subarray(0, cutAt), 'x'), { description: 'A new caption', copyright: null, takenAt: '2025-01-02T03:04:05' });
    }
  }
});

test('Content Credentials: an edit warns that the signature is broken', async () => {
  const signed: [string, Uint8Array][] = [
    ['jpeg', jpeg(jpegCredentials())],
    ['png', png(chunk('caBX', ascii('jumb....c2pa')))],
    ['webp', webp(['C2PA', ascii('jumb....c2pa')])],
  ];
  for (const [format, bytes] of signed) {
    const source = file(bytes, `signed.${format}`);
    assert.equal((await inspectMetadata(source)).contentCredentials, true, format);
    assert.deepEqual((await editMetadata(source, { author: 'Ada' })).warnings, ['content-credentials-broken'], format);
    // Nothing changed, nothing broken.
    assert.deepEqual((await editMetadata(source, {})).warnings, [], format);
    // Removing everything removes the record too, so no signature is left to be wrong.
    const { file: stripped } = await stripMetadata(source);
    assert.equal((await inspectMetadata(stripped)).contentCredentials, false, format);
  }
  // Other uses of the same places are not taken for a signature.
  assert.equal((await inspectMetadata(file(jpeg(segment(0xeb, ascii('JP\0\x01\0\0\0\x01....jumb....thumbnail'))), 'a.jpg'))).contentCredentials, false);
  assert.deepEqual((await editMetadata(file(jpeg(), 'a.jpg'), { author: 'Ada' })).warnings, []);
});

test('the package has its two entries and no dependencies', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(pkg.exports), ['./image', './pdf']);
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.peerDependencies, undefined);
  assert.equal(pkg.license, 'MIT');
});
