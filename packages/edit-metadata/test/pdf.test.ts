// PDF: files built here object by object, with every kind of metadata the
// library reads and removes. Pages draw from content streams whose bytes
// must come out unchanged.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { MetadataError, editMetadata, inspectMetadata, listMetadata, readMetadata, stripMetadata } from '../src/pdf/index.ts';
import { ascii, concat, has, segment } from './files.ts';

type Body = string | { dict: string; data: Uint8Array };

/** A PDF with these objects and a classic table; `update` appends an incremental update that changes objects. */
function pdf(objects: Record<number, Body>, trailer: string, update?: Record<number, Body>, updateTrailer?: string): Uint8Array {
  const parts: Uint8Array[] = [ascii('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')];
  let at = parts[0].length;
  const section = (list: Record<number, Body>, tail: string, prev?: number): number => {
    const offsets: [number, number][] = [];
    for (const [key, body] of Object.entries(list)) {
      offsets.push([Number(key), at]);
      const bytes = typeof body === 'string'
        ? ascii(`${key} 0 obj\n${body}\nendobj\n`)
        : concat(ascii(`${key} 0 obj\n<<${body.dict}/Length ${body.data.length}>>\nstream\n`), body.data, ascii('\nendstream\nendobj\n'));
      parts.push(bytes);
      at += bytes.length;
    }
    const start = at;
    let table = 'xref\n0 1\n0000000000 65535 f \n';
    for (const [num, offset] of offsets) table += `${num} 1\n${String(offset).padStart(10, '0')} 00000 n \n`;
    const size = Math.max(...offsets.map(([n]) => n)) + 1;
    const text = `${table}trailer\n<</Size ${size}${tail}${prev === undefined ? '' : `/Prev ${prev}`}>>\nstartxref\n${start}\n%%EOF\n`;
    parts.push(ascii(text));
    at += text.length;
    return start;
  };
  const first = section(objects, trailer);
  if (update) section(update, updateTrailer ?? trailer, first);
  return concat(...parts);
}

const CONTENT = ascii('BT /F1 12 Tf 72 720 Td (Hello) Tj ET');
const xmp = (body: string): Uint8Array =>
  ascii(`<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${body}</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`);
const DOC_XMP = xmp(
  '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" pdfaid:part="2" pdfaid:conformance="B">' +
    '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Xmp Title</rdf:li></rdf:Alt></dc:title><dc:creator><rdf:Seq><rdf:li>Jo Secret</rdf:li></rdf:Seq></dc:creator><xmp:CreatorTool>SecretTool</xmp:CreatorTool></rdf:Description>',
);
/** A JPEG with EXIF and a comment; the rest stands in for the picture. */
const PHOTO = concat(Uint8Array.of(0xff, 0xd8), segment(0xe0, ascii('JFIF\0\x01\x02\0\0\x01\0\x01\0\0')), segment(0xe1, ascii('Exif\0\0SecretCamera')), segment(0xfe, ascii('SecretComment')), segment(0xee, ascii('Adobe\0\x64\0\0\0\0\x01')), segment(0xda, new Uint8Array(10)), Uint8Array.of(1, 2, 3, 0xff, 0xd9));

/** Every kind of metadata, in a file with an earlier version. */
function full(extra = ''): Uint8Array {
  return pdf(
    {
      1: `<</Type/Catalog/Pages 2 0 R/Metadata 6 0 R/PieceInfo<</Illustrator<</Private(SecretPiece)>>>>/OCProperties<</OCGs[9 0 R]/D<</Order[9 0 R]>>>>/Names<</EmbeddedFiles<</Names[(a.txt)10 0 R]>>>>${extra}>>`,
      2: '<</Type/Pages/Kids[3 0 R]/Count 1>>',
      3: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</XObject<</Im1 7 0 R/Fm1 8 0 R>>/Properties<</L1 9 0 R>>>>/Thumb 12 0 R/LastModified(D:20200101)/Annots[13 0 R 14 0 R]/Metadata 15 0 R>>',
      4: { dict: '', data: CONTENT },
      5: '<</Title(Old Title)/Author(Jo Secret)/Producer(SecretProducer)/CreationDate(D:20200102030405+01\'00\')/Keywords(a, b)>>',
      6: { dict: '/Type/Metadata/Subtype/XML', data: DOC_XMP },
      7: { dict: '/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode', data: PHOTO },
      8: { dict: '/Type/XObject/Subtype/Form/BBox[0 0 1 1]/PTEX.FileName(/Users/secret/other.pdf)/PTEX.InfoDict 16 0 R', data: ascii('0 0 m') },
      9: '<</Type/OCG/Name(Layer)/Usage<</CreatorInfo<</Creator(SecretApp)/Subtype/Artwork>>>>>>',
      10: '<</Type/Filespec/F(a.txt)/UF(a.txt)/EF<</F 11 0 R>>>>',
      11: { dict: '/Type/EmbeddedFile', data: ascii('attached') },
      12: { dict: '/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', data: Uint8Array.of(1, 2, 3) },
      13: '<</Type/Annot/Subtype/Text/Rect[0 0 10 10]/Contents(Note)/T(Jo Commenter)>>',
      14: '<</Type/Annot/Subtype/Widget/FT/Tx/Rect[0 0 10 10]/T(field1)>>',
      15: { dict: '/Type/Metadata/Subtype/XML', data: xmp('<rdf:Description rdf:about="">SecretPageXmp</rdf:Description>') },
      16: '<</Author(Imported Secret)>>',
    },
    '/Root 1 0 R/Info 5 0 R/ID[<00112233445566778899aabbccddeeff><00112233445566778899aabbccddeeff>]',
    { 5: '<</Title(Old Title)/Author(Jo Secret)/Producer(SecretProducer)/CreationDate(D:20200102030405+01\'00\')/Keywords(a, b)/Subject(Second)>>' },
  );
}

const blob = (bytes: Uint8Array): Blob => new Blob([bytes as Uint8Array<ArrayBuffer>]);
const bytesOf = async (file: Blob): Promise<Uint8Array> => new Uint8Array(await file.arrayBuffer());
const rejects = (promise: Promise<unknown>, code: string): Promise<void> =>
  assert.rejects(promise, (error) => error instanceof MetadataError && error.code === code);

test('reads the fields from Info, and from XMP where Info has none', async () => {
  const fields = await readMetadata(blob(full()));
  assert.deepEqual(fields, {
    title: 'Old Title',
    author: 'Jo Secret',
    subject: 'Second',
    keywords: 'a, b',
    creator: 'SecretTool',
    producer: 'SecretProducer',
    createdAt: '2020-01-02T03:04:05+01:00',
  });
});

test('lists every kind of metadata', async () => {
  const sources = new Set((await listMetadata(blob(full()))).map((e) => e.source));
  for (const source of ['earlier-versions', 'info', 'xmp', 'application-data', 'thumbnail', 'picture', 'layer', 'imported-page', 'comment-author', 'attachment', 'conformance']) {
    assert.ok(sources.has(source as never), source);
  }
});

test('strip removes everything but comments, attachments and the conformance', async () => {
  const before = full();
  const { file } = await stripMetadata(blob(before));
  const after = await bytesOf(file);
  for (const secret of ['Secret', 'Old Title', 'Xmp Title', 'D:2020', 'Exif', '00112233445566778899aabbccddeeff', 'Thumb', 'PieceInfo']) assert.ok(!has(after, secret), secret);
  assert.ok(has(after, 'Hello'), 'the page content is copied');
  assert.ok(has(after, 'Jo Commenter') && has(after, 'field1') && has(after, 'attached') && has(after, 'Adobe'));
  assert.deepEqual(
    (await listMetadata(file)).map((e) => `${e.source}:${e.name}`).sort(),
    ['attachment:a.txt', 'comment-author:Author of a comment', 'conformance:pdfaid:conformance', 'conformance:pdfaid:part'],
  );
  assert.deepEqual(await readMetadata(file), {});
  assert.equal((await inspectMetadata(file)).pages, 1);
});

test('strip with commentNames removes the comment authors and keeps form field names', async () => {
  const { file } = await stripMetadata(blob(full()), { commentNames: true });
  const after = await bytesOf(file);
  assert.ok(!has(after, 'Jo Commenter'));
  assert.ok(has(after, 'field1'));
});

test('edit writes Info and XMP and leaves the earlier version out', async () => {
  const { file, warnings } = await editMetadata(blob(full()), { title: 'Новое имя', author: null, modifiedAt: '2024-05-06T07:08:09Z' });
  assert.deepEqual(warnings, ['earlier-versions-removed']);
  const after = await bytesOf(file);
  assert.ok(!has(after, 'Old Title') && !has(after, 'Xmp Title') && !has(after, 'Jo Secret'));
  assert.ok(has(after, 'Hello'));
  const fields = await readMetadata(file);
  assert.equal(fields.title, 'Новое имя');
  assert.equal(fields.author, undefined);
  assert.equal(fields.modifiedAt, '2024-05-06T07:08:09Z');
  assert.equal(fields.subject, 'Second');
  // The XMP says the same.
  const text = new TextDecoder().decode(after);
  assert.match(text, /<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Новое имя<\/rdf:li>/);
  assert.match(text, /<xmp:ModifyDate>2024-05-06T07:08:09Z<\/xmp:ModifyDate>/);
  assert.match(text, /\/ID \[<00112233445566778899aabbccddeeff>/);
});

test('edit adds Info and XMP to a file that has neither', async () => {
  const bare = pdf({ 1: '<</Type/Catalog/Pages 2 0 R>>', 2: '<</Type/Pages/Kids[3 0 R]/Count 1>>', 3: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 1 1]>>' }, '/Root 1 0 R');
  const { file } = await editMetadata(blob(bare), { title: 'T', createdAt: '2001-02-03' });
  assert.deepEqual(await readMetadata(file), { title: 'T', createdAt: '2001-02-03' });
  const list = await listMetadata(file);
  assert.ok(list.some((e) => e.source === 'xmp' && e.name === 'dc:title'));
});

test('PDF/A-4 gets the fields only in XMP, and its Info goes', async () => {
  const packet = (part: string): Uint8Array =>
    xmp(`<rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/"><pdfaid:part>${part}</pdfaid:part><pdfaid:rev>2020</pdfaid:rev></rdf:Description>`);
  const make = (part: string): Uint8Array =>
    pdf(
      {
        1: '<</Type/Catalog/Pages 2 0 R/Metadata 4 0 R>>',
        2: '<</Type/Pages/Kids[3 0 R]/Count 1>>',
        3: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 1 1]>>',
        4: { dict: '/Type/Metadata/Subtype/XML', data: packet(part) },
        5: '<</Producer(Only In Info)/Title(Old)>>',
      },
      '/Root 1 0 R/Info 5 0 R',
    );
  const { file } = await editMetadata(blob(make('4')), { title: 'New', author: 'Ada' });
  const after = new TextDecoder().decode(await bytesOf(file));
  assert.doesNotMatch(after, /\/Info\b/);
  assert.doesNotMatch(after, /\(Old\)/);
  assert.match(after, /<pdf:Producer>Only In Info<\/pdf:Producer>/);
  assert.match(after, /<pdfaid:part>4<\/pdfaid:part>/);
  assert.deepEqual(await readMetadata(file), { title: 'New', author: 'Ada', producer: 'Only In Info' });
  // Other parts keep Info.
  const { file: two } = await editMetadata(blob(make('2')), { title: 'New' });
  assert.match(new TextDecoder().decode(await bytesOf(two)), /\/Info \d+ 0 R/);
});

test('an edit that changes nothing gives the bytes back', async () => {
  const before = full();
  const { file } = await editMetadata(blob(before), { title: 'Old Title' });
  assert.deepEqual(await bytesOf(file), before);
});

test('rare object numbers give a short table', async () => {
  const sparse = pdf({ 1: '<</Type/Catalog/Pages 90000 0 R>>', 90000: '<</Type/Pages/Kids[90001 0 R]/Count 1>>', 90001: '<</Type/Page/Parent 90000 0 R/MediaBox[0 0 1 1]>>' }, '/Root 1 0 R');
  const { file } = await stripMetadata(blob(sparse));
  assert.ok(file.size < 1000, `${file.size} bytes`);
  assert.equal((await inspectMetadata(file)).editable, true);
});

test('object streams are read and written again packed', async () => {
  const objects = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>', '<</Type/Page/Parent 2 0 R/MediaBox[0 0 1 1]/Contents 4 0 R>>', '<</Title(Packed Secret)>>'];
  const nums = [1, 2, 3, 5];
  let offset = 0;
  const head = nums.map((n, i) => {
    const pair = `${n} ${offset}`;
    offset += objects[i].length + 1;
    return pair;
  }).join(' ') + '\n';
  const packed = deflateSync(Buffer.from(head + objects.join('\n') + '\n'));
  const parts: Uint8Array[] = [ascii('%PDF-1.5\n')];
  const at: number[] = [];
  const add = (bytes: Uint8Array): void => {
    at.push(parts.reduce((n, p) => n + p.length, 0));
    parts.push(bytes);
  };
  add(concat(ascii(`4 0 obj\n<</Length ${CONTENT.length}>>\nstream\n`), CONTENT, ascii('\nendstream\nendobj\n')));
  add(concat(ascii(`6 0 obj\n<</Type/ObjStm/N 4/First ${head.length}/Filter/FlateDecode/Length ${packed.length}>>\nstream\n`), packed, ascii('\nendstream\nendobj\n')));
  const xrefAt = parts.reduce((n, p) => n + p.length, 0);
  const rows = [[0, 0, 255], [2, 6, 0], [2, 6, 1], [2, 6, 2], [1, at[0], 0], [2, 6, 3], [1, at[1], 0], [1, xrefAt, 0]];
  const table = deflateSync(Buffer.from(rows.flatMap(([t, a, b]) => [t, (a >> 8) & 255, a & 255, b]).map((n) => n & 255)));
  add(concat(ascii(`7 0 obj\n<</Type/XRef/Size 8/W[1 2 1]/Root 1 0 R/Info 5 0 R/Filter/FlateDecode/Length ${table.length}>>\nstream\n`), table, ascii(`\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`)));
  const file = concat(...parts);
  assert.equal((await readMetadata(blob(file))).title, 'Packed Secret');
  const { file: stripped } = await stripMetadata(blob(file));
  const after = await bytesOf(stripped);
  assert.ok(has(after, '/Type /ObjStm') && has(after, '/Type /XRef'));
  assert.ok(has(after, 'BT /F1 12 Tf'));
  assert.deepEqual(await readMetadata(stripped), {});
  const { file: edited } = await editMetadata(blob(file), { title: 'New' });
  assert.equal((await readMetadata(edited)).title, 'New');
});

test('a file whose table is wrong is read by searching for its objects', async () => {
  const good = full();
  const broken = concat(good.subarray(0, good.length - 30), ascii('startxref\n12\n%%EOF\n'));
  assert.equal((await readMetadata(blob(broken))).producer, 'SecretProducer');
  const { file } = await stripMetadata(blob(broken));
  assert.deepEqual(await readMetadata(file), {});
});

test('refuses to change encrypted, signed and XFA files, each with its own code', async () => {
  const base = (catalog: string, trailer = ''): Uint8Array =>
    pdf({ 1: `<</Type/Catalog/Pages 2 0 R${catalog}>>`, 2: '<</Type/Pages/Kids[5 0 R]/Count 1>>', 3: '<</FT/Sig/T(s)/V 4 0 R>>', 4: '<</Type/Sig/Contents<00>>>', 5: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 1 1]>>' }, `/Root 1 0 R${trailer}`);
  await rejects(stripMetadata(blob(base('', '/Encrypt<</Filter/Standard/V 2>>'))), 'encrypted');
  await rejects(readMetadata(blob(base('', '/Encrypt<</Filter/Standard/V 2>>'))), 'encrypted');
  await rejects(editMetadata(blob(base('/AcroForm<</Fields[3 0 R]>>')), { title: 'x' }), 'signed');
  await rejects(stripMetadata(blob(base('/AcroForm<</Fields[]/XFA[(a)4 0 R]>>'))), 'xfa-form');
  // A signature field that was never signed is no signature.
  await stripMetadata(blob(base('/AcroForm<</Fields[]/SigFlags 1>>')));
  assert.deepEqual(await inspectMetadata(blob(base('/AcroForm<</Fields[3 0 R]>>'))), { format: 'pdf', editable: false, reason: 'signed', fields: {}, pages: 1 });
  // A document without pages is not rewritten.
  await rejects(stripMetadata(blob(pdf({ 1: '<</Type/Catalog/Pages 2 0 R>>', 2: '<</Type/Pages/Kids[]/Count 0>>' }, '/Root 1 0 R'))), 'damaged');
});

test('refuses damaged files, other formats and wrong edits', async () => {
  await rejects(readMetadata(blob(ascii('%PDF-1.4\nnothing here\n'))), 'damaged');
  await rejects(readMetadata(blob(ascii('GIF89a'))), 'unsupported-format');
  await rejects(readMetadata('a.pdf' as unknown as Blob), 'invalid-value');
  await rejects(editMetadata(blob(full()), { color: 'red' } as never), 'unsupported-field');
  await rejects(editMetadata(blob(full()), { createdAt: 'yesterday' }), 'invalid-value');
  await rejects(editMetadata(blob(full()), { title: 5 } as never), 'invalid-value');
  assert.deepEqual(await inspectMetadata(blob(ascii('GIF89a'))), { format: null, editable: false, fields: {}, pages: 0 });
});

test('limits: nesting and unpacking', async () => {
  const deep = pdf({ 1: `<</Type/Catalog/Pages 2 0 R/X ${'['.repeat(500)}${']'.repeat(500)}>>`, 2: '<</Type/Pages/Kids[]/Count 0>>' }, '/Root 1 0 R');
  await rejects(stripMetadata(blob(deep)), 'too-large');
  const bomb = deflateSync(Buffer.alloc(40 << 20));
  const xmpBomb = pdf({ 1: '<</Type/Catalog/Pages 2 0 R/Metadata 3 0 R>>', 2: '<</Type/Pages/Kids[]/Count 0>>', 3: { dict: '/Type/Metadata/Subtype/XML/Filter/FlateDecode', data: new Uint8Array(bomb) } }, '/Root 1 0 R');
  await rejects(readMetadata(blob(xmpBomb)), 'too-large');
});

test('random damage gives only MetadataError', async () => {
  const good = full();
  let seed = 7;
  const random = (n: number): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  for (let round = 0; round < 300; round++) {
    const bad = good.slice(0, round % 3 ? good.length : 40 + random(good.length - 40));
    for (let k = 0; k < 1 + random(8); k++) bad[random(bad.length)] = random(256);
    for (const run of [() => readMetadata(blob(bad)), () => listMetadata(blob(bad)), () => stripMetadata(blob(bad)), () => editMetadata(blob(bad), { title: 'x' }), () => inspectMetadata(blob(bad))]) {
      try {
        await run();
      } catch (error) {
        assert.ok(error instanceof MetadataError, `round ${round}: ${String(error)}`);
      }
    }
  }
});
