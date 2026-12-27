// The checks of the manual page. They run twice: on the page and in a worker.

import { MetadataError, editMetadata, inspectMetadata, listMetadata, readMetadata, stripMetadata } from '/dist/image/index.js';

const ascii = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const le32 = (n) => Uint8Array.of(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24);
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const riffChunk = (tag, data) => concat(ascii(tag), le32(data.length), data, new Uint8Array(data.length & 1));
/** A WebP container around filler: enough for the metadata code, not a picture a browser can show. */
const stubWebp = (...chunks) => {
  const body = concat(ascii('WEBP'), riffChunk('VP8 ', Uint8Array.of(0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, 16, 0, 16, 0, 9, 8, 7, 6, 5, 4)), ...chunks);
  return concat(ascii('RIFF'), le32(body.length), body);
};

const be32 = (n) => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const crcTable = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc32 = (bytes) => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};
const pngChunk = (type, data) => {
  const body = concat(ascii(type), data);
  return concat(be32(data.length), body, be32(crc32(body)));
};
/** zlib data made by this browser's own compressor. */
const deflate = async (bytes) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
/** A PNG of this browser with chunks put after its header chunk. */
const withChunks = async (picture, ...chunks) => {
  const bytes = new Uint8Array(await picture.arrayBuffer());
  return new Blob([bytes.subarray(0, 33), ...chunks, bytes.subarray(33)]);
};

/** A picture encoded by this browser, or null when it cannot write the type. */
async function encoded(type) {
  let blob;
  const paint = (canvas) => {
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#2a6fdb';
    ctx.fillRect(0, 0, 64, 48);
    ctx.fillStyle = '#f2c14e';
    ctx.fillRect(10, 8, 30, 20);
  };
  if (typeof OffscreenCanvas === 'function') {
    const canvas = new OffscreenCanvas(64, 48);
    paint(canvas);
    blob = await canvas.convertToBlob({ type });
  } else {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 48;
    paint(canvas);
    blob = await new Promise((resolve) => canvas.toBlob(resolve, type));
  }
  const { format } = await inspectMetadata(blob);
  return blob && `image/${format}` === type ? blob : null;
}

const VALUES = {
  author: 'Ada Lovelace',
  description: 'Analytical engine, first sketch',
  copyright: '(c) 1843 Ada',
  takenAt: '2024-05-06T07:08:09+02:00',
  location: { latitude: 51.5007, longitude: -0.1246, altitude: 12.5 },
};
/** Equal as data, whatever the order of the keys. */
const canonical = (value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
    : value;
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const text = async (blob) => String.fromCharCode(...new Uint8Array(await blob.arrayBuffer()));

/** @returns {Promise<{ name: string, pass: boolean, details: string }[]>} */
export async function runChecks() {
  const results = [];
  const check = async (name, run) => {
    try {
      const details = await run();
      results.push({ name, pass: true, details: details ?? '' });
    } catch (error) {
      results.push({ name, pass: false, details: `${error?.code ?? ''} ${error?.message ?? error}` });
    }
  };
  const expect = (ok, message) => {
    if (!ok) throw new Error(message);
  };

  for (const type of ['image/jpeg', 'image/png', 'image/webp']) {
    await check(`${type}: edit, read back, strip; the picture still opens`, async () => {
      const picture = await encoded(type);
      const source = picture ?? new Blob([stubWebp()]);
      const { file: edited, warnings } = await editMetadata(new File([source], 'photo', { type }), VALUES);
      expect(same(await readMetadata(edited), { ...(await readMetadata(source)), ...VALUES }), `read back: ${JSON.stringify(await readMetadata(edited))}`);
      expect(warnings.length === 0, `warnings: ${warnings}`);
      expect(edited.type === type && edited.name === 'photo', `type ${edited.type}, name ${edited.name}`);
      const { file: stripped } = await stripMetadata(edited);
      expect(!(await text(stripped)).includes('Ada Lovelace'), 'the author is still in the stripped file');
      expect(same(await readMetadata(stripped), {}), `after strip: ${JSON.stringify(await readMetadata(stripped))}`);
      if (!picture) return 'this browser cannot write the type: checked on a container without a real picture';
      for (const result of [edited, stripped]) {
        const bitmap = await createImageBitmap(result);
        expect(bitmap.width === 64 && bitmap.height === 48, `decoded as ${bitmap.width}x${bitmap.height}`);
        bitmap.close();
      }
      return `${source.size} B, edited ${edited.size} B, stripped ${stripped.size} B`;
    });
  }

  await check('inspectMetadata: a good file', async () => {
    const { file } = await editMetadata(await encoded('image/jpeg'), { author: 'Ada' });
    const seen = await inspectMetadata(file);
    expect(seen.format === 'jpeg' && seen.editable === true && seen.reason === undefined && seen.fields.author === 'Ada' && seen.contentCredentials === false, JSON.stringify(seen));
    return JSON.stringify(seen);
  });

  await check('inspectMetadata: another format and a damaged file give an answer, not an error', async () => {
    const other = await inspectMetadata(new Blob(['%PDF-1.7 not an image']));
    expect(other.format === null && other.editable === false && other.reason === 'unsupported-format' && same(other.fields, {}), JSON.stringify(other));
    const cut = await inspectMetadata(new Blob([stubWebp().subarray(0, 24)]));
    expect(cut.format === 'webp' && cut.editable === false && cut.reason === 'damaged', JSON.stringify(cut));
    return `${JSON.stringify(other)} ${JSON.stringify(cut)}`;
  });

  await check('MetadataError and its codes', async () => {
    const picture = await encoded('image/png');
    const codes = [];
    for (const run of [
      () => readMetadata(new Blob(['GIF89a'])),
      () => editMetadata(picture, { camera: 'x' }),
      () => editMetadata(new Blob([stubWebp()]), { orientation: 6 }),
      () => editMetadata(picture, { takenAt: 'yesterday' }),
      () => editMetadata(new Blob([stubWebp().subarray(0, 24)]), { author: 'x' }),
      async () => editMetadata(await encoded('image/jpeg'), { description: 'x'.repeat(70000) }),
    ]) {
      try {
        await run();
        codes.push('no error');
      } catch (error) {
        codes.push(error instanceof MetadataError ? error.code : `not a MetadataError: ${error}`);
      }
    }
    const wanted = ['unsupported-format', 'unsupported-field', 'unsupported-field', 'invalid-value', 'damaged', 'too-large'];
    expect(same(codes, wanted), codes.join(', '));
    return codes.join(', ');
  });

  for (const type of ['image/jpeg', 'image/png', 'image/webp']) {
    await check(`${type}: listMetadata shows what was written; after stripMetadata nothing is left`, async () => {
      const picture = (await encoded(type)) ?? new Blob([stubWebp()]);
      const { file: edited } = await editMetadata(picture, VALUES);
      const entries = await listMetadata(edited);
      const value = (name) => entries.find((e) => e.name === name)?.value;
      expect(value('Artist') === 'Ada Lovelace' && value('Copyright') === '(c) 1843 Ada', JSON.stringify(entries));
      expect(value('GPSLatitude') === '51.5007' && value('GPSLongitude') === '-0.1246', JSON.stringify(entries));
      const { file: stripped } = await stripMetadata(edited);
      const left = await listMetadata(stripped);
      expect(left.every((e) => e.name === 'Orientation'), `after strip: ${JSON.stringify(left)}`);
      return `${entries.length} entries, ${left.length} after strip`;
    });
  }

  await check('listMetadata unpacks compressed PNG texts and refuses a zlib bomb', async () => {
    const picture = await encoded('image/png');
    const prompt = '{"3":{"class_type":"KSampler","inputs":{"seed":42}}}';
    const bomb = await deflate(new Uint8Array(64 << 20));
    const file = await withChunks(
      picture,
      pngChunk('tEXt', ascii('parameters\0a lighthouse, Steps: 30')),
      pngChunk('zTXt', concat(ascii('prompt\0\0'), await deflate(new TextEncoder().encode(prompt)))),
      pngChunk('iTXt', concat(ascii('workflow\0\x01\0\0\0'), await deflate(new TextEncoder().encode('{"nodes":[]} ünï')))),
      pngChunk('zTXt', concat(ascii('bomb\0\0'), bomb)),
    );
    const started = performance.now();
    const entries = await listMetadata(file);
    const took = performance.now() - started;
    const value = (name) => entries.find((e) => e.name === name)?.value;
    expect(value('parameters') === 'a lighthouse, Steps: 30' && value('prompt') === prompt && value('workflow') === '{"nodes":[]} ünï', JSON.stringify(entries));
    const refused = entries.find((e) => e.name === 'bomb');
    expect(refused && refused.value === undefined && refused.size === bomb.length + 6, JSON.stringify(refused));
    expect(took < 5000, `took ${Math.round(took)} ms`);
    return `bomb of ${bomb.length} B refused in ${Math.round(took)} ms`;
  });

  await check('editMetadata: an edit that changes nothing gives the same bytes and no warning', async () => {
    const signed = new Blob([stubWebp(riffChunk('C2PA', ascii('jumb....c2pa')))]);
    const { file: edited } = await editMetadata(signed, { author: 'Ada', location: { latitude: 1, longitude: 2 } });
    const again = await editMetadata(edited, await readMetadata(edited));
    expect(again.warnings.length === 0, `warnings: ${again.warnings}`);
    expect((await text(again.file)) === (await text(edited)), 'the bytes changed');
    return `${edited.size} B, unchanged`;
  });

  await check('Content Credentials: found, and an edit warns', async () => {
    const signed = new Blob([stubWebp(riffChunk('C2PA', ascii('jumb....c2pa')))]);
    const seen = await inspectMetadata(signed);
    expect(seen.contentCredentials === true && seen.editable === true, JSON.stringify(seen));
    const { warnings } = await editMetadata(signed, { author: 'Ada' });
    expect(same(warnings, ['content-credentials-broken']), `warnings: ${warnings}`);
    expect((await editMetadata(signed, {})).warnings.length === 0, 'an empty edit warned');
    const { file: stripped } = await stripMetadata(signed);
    expect((await inspectMetadata(stripped)).contentCredentials === false, 'the record survived stripMetadata');
    return 'content-credentials-broken';
  });

  // HEIC and AVIF made by image-recode's tests. Safari opens both, Chrome only AVIF:
  // where the browser opens the file, the pixels before and after must be the same.
  const pixels = async (blob) => {
    try {
      const bitmap = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
      return context.getImageData(0, 0, canvas.width, canvas.height).data.join(',');
    } catch {
      return null;
    }
  };
  for (const name of ['picture.avif', 'picture.heic', 'turned.avif', 'turned.heic']) {
    await check(`${name}: edit, read back, list, strip; the same pixels`, async () => {
      const source = await (await fetch(`/test/browser/heif/${name}`)).blob();
      const type = name.endsWith('avif') ? 'image/avif' : 'image/heic';
      const { file: edited } = await editMetadata(new File([source], name), VALUES);
      expect(edited.type === type, `type ${edited.type}`);
      expect(same(await readMetadata(edited), { ...(await readMetadata(source)), ...VALUES }), `read back: ${JSON.stringify(await readMetadata(edited))}`);
      expect((await listMetadata(edited)).some((entry) => entry.name === 'GPSLatitude'), 'no GPSLatitude in the list');
      const { file: stripped } = await stripMetadata(edited);
      expect((await listMetadata(stripped)).length === 0, `left after strip: ${JSON.stringify(await listMetadata(stripped))}`);
      expect(!(await text(stripped)).includes('Ada Lovelace'), 'the author is still in the stripped file');
      let refused = '';
      await editMetadata(source, { orientation: 3 }).catch((error) => (refused = error.code));
      expect(refused === 'unsupported-field', `orientation: ${refused || 'accepted'}`);
      const before = await pixels(source);
      if (before === null) return `this browser does not open ${type}: checked the bytes only`;
      expect((await pixels(edited)) === before, 'the edited file shows other pixels');
      expect((await pixels(stripped)) === before, 'the stripped file shows other pixels');
      return `${source.size} B, edited ${edited.size} B, stripped ${stripped.size} B; same pixels`;
    });
  }

  await check('A JPEG with a second picture (MPF): strip empties both, the index stays right, both pictures open', async () => {
    const picture = await encoded('image/jpeg');
    if (!picture) return 'this browser cannot write JPEG';
    const jpegBytes = new Uint8Array(await picture.arrayBuffer());
    const app = (marker, data) => concat(Uint8Array.of(0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255), data);
    const secret = (who) => app(0xe1, concat(ascii('http://ns.adobe.com/xap/1.0/\0'), ascii(`<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/" hdrgm:Version="1.0" dc:source="${who}"/></rdf:RDF></x:xmpmeta>`)));
    const second = concat(jpegBytes.subarray(0, 2), secret('Second secret'), app(0xfe, ascii('camera comment')), jpegBytes.subarray(2));
    const be = (n, size) => Array.from({ length: size }, (_, i) => (n >>> (8 * (size - 1 - i))) & 255);
    const build = (offset) => {
      const tiff = Uint8Array.from([...ascii('MM'), ...be(42, 2), ...be(8, 4), ...be(1, 2), ...be(0xb002, 2), ...be(7, 2), ...be(32, 4), ...be(26, 4), ...be(0, 4), ...be(0x30000, 4), ...be(0, 4), ...be(0, 4), 0, 0, 0, 0, ...be(0, 4), ...be(second.length, 4), ...be(offset, 4), 0, 0, 0, 0]);
      const head = concat(jpegBytes.subarray(0, 2), secret('First secret'), app(0xe2, concat(ascii('MPF\0'), tiff)));
      const whole = concat(head, jpegBytes.subarray(2), second);
      const want = head.length + jpegBytes.length - 2 - (head.length - tiff.length);
      return want === offset ? whole : build(want);
    };
    const source = new File([build(0)], 'hdr.jpg', { type: 'image/jpeg' });
    const listed = (await listMetadata(source)).map((entry) => entry.name);
    expect(listed.filter((name) => name === 'dc:source').length === 2 && listed.includes('Comment'), `listed: ${listed}`);
    const { file: stripped } = await stripMetadata(source);
    const out = new Uint8Array(await stripped.arrayBuffer());
    const all = await text(stripped);
    expect(!all.includes('secret') && !all.includes('camera comment'), 'something of the second picture is left');
    expect(all.includes('hdrgm:Version="1.0"'), 'the gain-map version is gone');
    expect((await listMetadata(stripped)).length === 0, `left: ${JSON.stringify(await listMetadata(stripped))}`);
    const nested = new Blob([out.subarray(out.length - second.length)], { type: 'image/jpeg' });
    for (const blob of [stripped, nested]) {
      const bitmap = await createImageBitmap(blob);
      expect(bitmap.width === 64 && bitmap.height === 48, `decoded as ${bitmap.width}x${bitmap.height}`);
      bitmap.close();
    }
    return `${source.size} B, stripped ${stripped.size} B; both pictures open`;
  });

  return results;
}
