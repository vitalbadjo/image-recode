// The checks of the manual page. They run twice: on the page and in a worker.

import { MetadataError, editMetadata, inspectMetadata, readMetadata, stripMetadata } from '/dist/image/index.js';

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

  return results;
}
