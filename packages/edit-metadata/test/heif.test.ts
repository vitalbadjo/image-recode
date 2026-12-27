// HEIC and AVIF: reading, listing, editing and removing metadata in files
// built here box by box. The picture is a stand-in that is never decoded;
// what matters is that its bytes and where they are stay right.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MetadataError, editMetadata, inspectMetadata, listMetadata, readMetadata, stripMetadata } from '../src/image/index.ts';
import { parseHeif } from '../src/image/heif-boxes.ts';
import { ascii, concat, has } from './files.ts';

const be = (n: number, size: number): number[] => Array.from({ length: size }, (_, i) => Math.floor(n / 2 ** (8 * (size - 1 - i))) % 256);
const box = (type: string, ...body: (Uint8Array | number[])[]): Uint8Array => {
  const content = concat(...body.map((part) => Uint8Array.from(part)));
  return concat(Uint8Array.from(be(8 + content.length, 4)), ascii(type), content);
};
const full = (type: string, version: number, ...body: (Uint8Array | number[])[]): Uint8Array => box(type, [version, 0, 0, 0], ...body);

/** A little-endian TIFF block with Artist = "Jo" and a GPS latitude. */
function tiff(): Uint8Array {
  const out = [0x49, 0x49, 42, 0, 8, 0, 0, 0];
  const le = (n: number, size: number): number[] => Array.from({ length: size }, (_, i) => (n >> (8 * i)) & 255);
  // IFD0: Artist (0x013b, ASCII, 3, "Jo\0"), GPS pointer (0x8825, LONG, 1)
  out.push(...le(2, 2), ...le(0x013b, 2), ...le(2, 2), ...le(3, 4), ...ascii('Jo\0'), 0, ...le(0x8825, 2), ...le(4, 2), ...le(1, 4), ...le(38, 4), ...le(0, 4));
  // GPS IFD at 38: LatitudeRef N
  out.push(...le(1, 2), ...le(1, 2), ...le(2, 2), ...le(2, 4), ...ascii('N\0'), 0, 0, ...le(0, 4));
  return Uint8Array.from(out);
}

const XMP = ascii('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator><rdf:Seq><rdf:li>Jo</rdf:li></rdf:Seq></dc:creator></rdf:Description></rdf:RDF></x:xmpmeta>');
const GAIN_XMP = ascii('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:HDRGainMap="http://ns.apple.com/HDRGainMap/1.0/" HDRGainMap:HDRGainMapVersion="65536"/></rdf:RDF></x:xmpmeta>');
const PICTURE = Uint8Array.from({ length: 40 }, (_, i) => 100 + i);
const GAIN = Uint8Array.from({ length: 12 }, (_, i) => 200 + i);
const C2PA = [0xd8, 0xfe, 0xc3, 0xd6, 0x1b, 0x0e, 0x48, 0x3c, 0x92, 0x97, 0x58, 0x28, 0x87, 0x7e, 0xc4, 0x81];

interface Options {
  brand?: string;
  exif?: boolean;
  xmp?: boolean;
  extra?: Uint8Array[];
  /** Put the EXIF bytes over the picture. */
  overlap?: boolean;
}

/** ftyp, meta (items: 1 picture, 2 EXIF, 3 XMP, 4 gain map, 5 its XMP), mdat, then `extra`. */
function heif(o: Options = {}): Uint8Array {
  const exifData = concat(Uint8Array.of(0, 0, 0, 6), ascii('Exif\0\0'), tiff());
  const datas: [number, Uint8Array][] = [[1, PICTURE], [4, GAIN], [5, GAIN_XMP]];
  if (o.exif !== false) datas.push([2, exifData]);
  if (o.xmp !== false) datas.push([3, XMP]);
  const infe = (id: number, type: string, mime = ''): Uint8Array => full('infe', 2, be(id, 2), [0, 0], ascii(type), [0], mime ? concat(ascii(mime), Uint8Array.of(0)) : []);
  const ids = datas.map(([id]) => id);
  const make = (mdatAt: number): Uint8Array => {
    let at = mdatAt + 8;
    const iloc = full('iloc', 1, [0x44, 0x00], be(datas.length, 2), ...datas.map(([id, data]) => {
      const offset = o.overlap && id === 2 ? mdatAt + 8 : at;
      if (!(o.overlap && id === 2)) at += data.length;
      return concat(Uint8Array.from([...be(id, 2), 0, 0, 0, 0, 0, 1, ...be(offset, 4), ...be(data.length, 4)]));
    }));
    const links = [box('auxl', be(4, 2), be(1, 2), be(1, 2)), box('cdsc', be(5, 2), be(1, 2), be(4, 2))];
    if (ids.includes(2)) links.push(box('cdsc', be(2, 2), be(1, 2), be(1, 2)));
    if (ids.includes(3)) links.push(box('cdsc', be(3, 2), be(1, 2), be(1, 2)));
    const meta = full(
      'meta',
      0,
      full('hdlr', 0, [0, 0, 0, 0], ascii('pict'), new Uint8Array(13)),
      full('pitm', 0, be(1, 2)),
      full('iinf', 0, be(ids.length, 2), ...ids.map((id) => (id === 2 ? infe(2, 'Exif') : id === 3 || id === 5 ? infe(id, 'mime', 'application/rdf+xml') : infe(id, 'hvc1')))),
      iloc,
      full('iref', 0, ...links),
    );
    const ftyp = box('ftyp', ascii(o.brand ?? 'heic'), [0, 0, 0, 0], ascii('mif1'), ascii(o.brand ?? 'heic'));
    const mdat = box('mdat', ...datas.filter(([id]) => !(o.overlap && id === 2)).map(([, data]) => data));
    const head = concat(ftyp, meta);
    return head.length === mdatAt ? concat(head, mdat, ...(o.extra ?? [])) : make(head.length);
  };
  return make(0);
}

const blob = (bytes: Uint8Array): File => new File([bytes as Uint8Array<ArrayBuffer>], 'photo.heic');
const bytesOf = async (file: Blob): Promise<Uint8Array> => new Uint8Array(await file.arrayBuffer());
const picture = (bytes: Uint8Array, id = 1): Uint8Array => parseHeif(bytes, () => new Error('damaged')).data(id);

test('HEIC and AVIF: read, list and inspect', async () => {
  const file = heif({ extra: [box('uuid', C2PA, ascii('manifest')), box('sefd', ascii('samsung'))] });
  assert.equal((await readMetadata(blob(file))).author, 'Jo');
  const list = await listMetadata(blob(file));
  assert.deepEqual(list.map((e) => e.name), ['Artist', 'GPSLatitudeRef', 'dc:creator', 'Content Credentials', 'sefd']);
  const inspection = await inspectMetadata(blob(file));
  assert.equal(inspection.format, 'heic');
  assert.equal(inspection.editable, true);
  assert.equal(inspection.contentCredentials, true);
  assert.equal((await inspectMetadata(blob(heif({ brand: 'avif' })))).format, 'avif');
});

test('HEIC and AVIF: stripMetadata keeps every offset and the XMP of the gain map', async () => {
  const file = heif({ extra: [box('uuid', C2PA, ascii('manifest')), box('sefd', ascii('samsung')), box('zzzz', ascii('vendor'))] });
  const { file: stripped } = await stripMetadata(blob(file));
  assert.equal(stripped.type, 'image/heic');
  const out = await bytesOf(stripped);
  assert.equal(out.length, file.length);
  assert.deepEqual(picture(out), PICTURE);
  assert.deepEqual(picture(out, 4), GAIN);
  assert.deepEqual(picture(out, 5), GAIN_XMP);
  // The picture is where it was, byte for byte.
  const at = Buffer.from(file).indexOf(Buffer.from(PICTURE));
  assert.equal(Buffer.from(out).indexOf(Buffer.from(PICTURE)), at);
  assert.equal(has(out, 'Jo'), false);
  assert.equal(has(out, 'manifest'), false);
  assert.equal(has(out, 'samsung'), false);
  assert.deepEqual(await listMetadata(stripped), []);
  assert.deepEqual(await readMetadata(stripped), {});
  assert.equal((await inspectMetadata(stripped)).contentCredentials, false);
  // Nothing left to remove: the same bytes.
  assert.deepEqual(await bytesOf((await stripMetadata(stripped)).file), out);
});

test('HEIC and AVIF: editMetadata changes EXIF and XMP and keeps the picture', async () => {
  const file = heif({ extra: [box('uuid', C2PA, ascii('manifest'))] });
  const { file: edited, warnings } = await editMetadata(blob(file), { author: 'Ann', location: { latitude: 1.5, longitude: 2.5 } });
  assert.deepEqual(warnings, ['content-credentials-broken']);
  const out = await bytesOf(edited);
  const values = await readMetadata(edited);
  assert.equal(values.author, 'Ann');
  assert.equal(values.location?.latitude, 1.5);
  assert.deepEqual(picture(out), PICTURE);
  assert.equal(Buffer.from(out).indexOf(Buffer.from(PICTURE)), Buffer.from(file).indexOf(Buffer.from(PICTURE)));
  assert.equal(has(out, '>Jo<'), false, 'the old XMP is zeroed');
  // Removing the place removes GPS.
  const { file: noPlace } = await editMetadata(edited, { location: null });
  assert.equal((await listMetadata(noPlace)).some((e) => e.name.startsWith('GPS')), false);
  // An edit that changes nothing gives the same bytes and breaks nothing.
  const same = await editMetadata(blob(file), { author: 'Jo' });
  assert.deepEqual(await bytesOf(same.file), file);
  assert.deepEqual(same.warnings, []);
});

test('HEIC and AVIF: EXIF is added to a file without it, and the picture moves with its offset', async () => {
  const file = heif({ exif: false, xmp: false, brand: 'avif' });
  const { file: edited } = await editMetadata(blob(file), { author: 'Ann', takenAt: '2024-05-06T07:08:09' });
  assert.equal(edited.type, 'image/avif');
  const out = await bytesOf(edited);
  assert.ok(out.length > file.length);
  assert.deepEqual(picture(out), PICTURE);
  assert.deepEqual(picture(out, 4), GAIN);
  assert.equal((await readMetadata(edited)).author, 'Ann');
  assert.deepEqual(await listMetadata((await stripMetadata(edited)).file), []);
});

test('HEIC and AVIF: what cannot be done safely is refused with MetadataError', async () => {
  const code = async (run: Promise<unknown>): Promise<string> => {
    try {
      await run;
      return 'ok';
    } catch (error) {
      assert.ok(error instanceof MetadataError, String(error));
      return error.code;
    }
  };
  const file = heif();
  assert.equal(await code(editMetadata(blob(file), { orientation: 6 })), 'unsupported-field');
  assert.equal(await code(editMetadata(blob(file), { orientation: undefined })), 'ok');
  assert.equal(await code(editMetadata(blob(heif({ exif: false, extra: [box('moov', ascii('movie'))] })), { author: 'A' })), 'damaged');
  const open = heif({ extra: [box('free', ascii('tail'))] });
  new DataView(open.buffer).setUint32(open.length - 12, 0);
  assert.equal(await code(editMetadata(blob(open), { author: 'A' })), 'damaged');
  assert.equal(await code(stripMetadata(blob(open))), 'ok');
  assert.equal(await code(stripMetadata(blob(heif({ overlap: true })))), 'damaged');
  assert.equal((await inspectMetadata(blob(heif({ overlap: true })))).editable, false);
  // Cut anywhere, a file gives a result or a MetadataError, never another error.
  for (let length = 12; length < file.length; length += 7) {
    const cut = blob(file.subarray(0, length));
    for (const run of [readMetadata(cut), listMetadata(cut), stripMetadata(cut), editMetadata(cut, { author: 'A' })]) await code(run);
    const inspection = await inspectMetadata(cut);
    assert.ok(inspection.format === 'heic');
  }
});
