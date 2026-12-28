// The parts of convertImage that run before any browser API is touched.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ImageRecodeError, convertImage, convertImages, type ConvertOptions, type ConvertedItem } from '../../src/index.ts';
import { place } from '../../src/native.ts';

const blob = new Blob([new Uint8Array([1, 2, 3])]);

async function codeOf(options: unknown): Promise<string> {
  try {
    await convertImage(blob, options as ConvertOptions);
  } catch (error) {
    assert.ok(error instanceof ImageRecodeError, `expected ImageRecodeError, got ${String(error)}`);
    return error.code;
  }
  return 'resolved';
}

test('rejects unknown formats and bad numbers with invalid-options', async () => {
  assert.equal(await codeOf({ to: 'gif' }), 'invalid-options');
  assert.equal(await codeOf({}), 'invalid-options');
  assert.equal(await codeOf(undefined), 'invalid-options');
  assert.equal(await codeOf({ to: 'webp', quality: 101 }), 'invalid-options');
  assert.equal(await codeOf({ to: 'webp', quality: -1 }), 'invalid-options');
  assert.equal(await codeOf({ to: 'jpeg', quality: Number.NaN }), 'invalid-options');
  assert.equal(await codeOf({ to: 'png', maxWidth: 800 }), 'invalid-options');
  // A misspelt name is refused, not ignored; the message names it.
  assert.equal(await codeOf({ to: 'webp', qualty: 50 }), 'invalid-options');
  assert.equal(await codeOf({ to: 'webp', resize: { width: 10, heigth: 20 } }), 'invalid-options');
  assert.equal(await codeOf({ to: 'webp', toString: 1 }), 'invalid-options');
  await assert.rejects(convertImage(new Blob(['x']), { to: 'webp', resise: { width: 10 } } as unknown as ConvertOptions), /Unknown option `resise`/);
  // Every real name is accepted: the failure is then about the image, not the options.
  assert.equal(
    await codeOf({ to: 'jpeg', quality: 80, resize: { width: 10, height: 10, fit: 'contain', upscale: true }, background: '#fff', metadata: 'keep', editMetadata: { author: 'A' }, signal: new AbortController().signal }),
    'decode-failed',
  );
  assert.equal(await codeOf({ to: 'png', metadata: 'everything' }), 'invalid-options');
});

test('background is a colour string and only for JPEG', async () => {
  assert.equal(await codeOf({ to: 'webp', background: '#fff' }), 'invalid-options');
  assert.equal(await codeOf({ to: 'png', background: '#fff' }), 'invalid-options');
  assert.equal(await codeOf({ to: 'jpeg', background: '' }), 'invalid-options');
  assert.equal(await codeOf({ to: 'jpeg', background: 0xffffff }), 'invalid-options');
});

test('chroma is an option of JPEG and AVIF only', async () => {
  assert.equal(await codeOf({ to: 'webp', chroma: '4:4:4' }), 'invalid-options');
  assert.equal(await codeOf({ to: 'png', chroma: '4:2:0' }), 'invalid-options');
  assert.equal(await codeOf({ to: 'avif', chroma: '4:2:0' }), 'decode-failed');
  assert.equal(await codeOf({ to: 'avif', quality: 101 }), 'invalid-options');
  assert.equal(await codeOf({ to: 'avif', quality: 50 }), 'decode-failed');
  await assert.rejects(convertImage(blob, { to: 'webp', chroma: '4:4:4' } as unknown as ConvertOptions), /Unknown option `chroma`/);
  // With JPEG it gets past the checks; its value is checked where the encoder is loaded (test/unit/jpeg-worker.test.ts).
  assert.equal(await codeOf({ to: 'jpeg', chroma: '4:4:4' }), 'decode-failed');
  assert.equal(await codeOf({ to: 'jpeg', chroma: '4:2:0', quality: 90 }), 'decode-failed');
});

test('maxBytes is a whole number of bytes above 0, for every format, checked before any work', async () => {
  for (const maxBytes of [0, -1, 1.5, Number.NaN, Infinity, '1000', null]) {
    assert.equal(await codeOf({ to: 'jpeg', maxBytes }), 'invalid-options');
  }
  for (const to of ['webp', 'jpeg', 'avif', 'png']) assert.equal(await codeOf({ to, maxBytes: 100_000 }), 'decode-failed');
  assert.throws(() => convertImages([blob], { to: 'webp', maxBytes: 0 }), /maxBytes/);
  await assert.rejects(convertImage(blob, { to: 'png', maxBytes: 1 }), (error: ImageRecodeError) => error.code === 'decode-failed');
});

test('editMetadata is checked before any work: no orientation, valid fields', async () => {
  assert.equal(await codeOf({ to: 'webp', editMetadata: { orientation: 6 } }), 'invalid-options');
  assert.equal(await codeOf({ to: 'webp', editMetadata: 'author' }), 'invalid-options');
  assert.equal(await codeOf({ to: 'webp', editMetadata: null }), 'invalid-options');
  assert.equal(await codeOf({ to: 'jpeg', editMetadata: { author: '' } }), 'invalid-options');
  assert.equal(await codeOf({ to: 'png', editMetadata: { takenAt: 'yesterday' } }), 'invalid-options');
  assert.equal(await codeOf({ to: 'png', metadata: 'keep', editMetadata: { title: 'x' } }), 'invalid-options');
  // A valid edit gets past the checks and fails only where the browser is needed.
  assert.notEqual(await codeOf({ to: 'webp', editMetadata: { author: 'A', location: null } }), 'invalid-options');
});

test('an already aborted signal rejects with aborted', async () => {
  const controller = new AbortController();
  controller.abort(new Error('user left the page'));
  try {
    await convertImage(blob, { to: 'webp', signal: controller.signal });
    assert.fail('should have rejected');
  } catch (error) {
    assert.ok(error instanceof ImageRecodeError);
    assert.equal(error.code, 'aborted');
    assert.equal((error.cause as Error).message, 'user left the page');
  }
});

test('resize options are checked before any work', async () => {
  const bad: unknown[] = [
    null, 800, {}, { width: 0 }, { width: 10.5 }, { width: '800' }, { height: -1 }, { width: 800, fit: 'fill' },
    { width: 800, fit: 'cover' }, { height: 600, fit: 'contain' }, { width: 800, upscale: 'yes' },
  ];
  for (const resize of bad) {
    assert.equal(await codeOf({ to: 'webp', resize }), 'invalid-options', JSON.stringify(resize));
  }
  // Valid ones get past the checks and fail later, on the input that is not an image.
  const good: unknown[] = [
    { width: 800 }, { height: 600 }, { width: 800, height: 600 }, { width: 800, height: 600, fit: 'cover' },
    { width: 800, height: 600, fit: 'contain', upscale: true },
  ];
  for (const resize of good) {
    assert.notEqual(await codeOf({ to: 'webp', resize }), 'invalid-options', JSON.stringify(resize));
  }
  // The margin colour of 'contain' is accepted for every format; elsewhere only for JPEG.
  assert.notEqual(await codeOf({ to: 'png', background: '#fff', resize: { width: 8, height: 8, fit: 'contain' } }), 'invalid-options');
  assert.equal(await codeOf({ to: 'png', background: '#fff', resize: { width: 8, height: 8, fit: 'cover' } }), 'invalid-options');
});

const sizeOf = (w: number, h: number, resize: Parameters<typeof place>[2]) => {
  const p = place(w, h, resize);
  return [p.width, p.height];
};

test("fit 'inside': fits within the size, keeps the proportions, only shrinks", () => {
  assert.deepEqual(sizeOf(4000, 3000, undefined), [4000, 3000]);
  assert.deepEqual(sizeOf(4000, 3000, { width: 1600 }), [1600, 1200]);
  assert.deepEqual(sizeOf(4000, 3000, { height: 600 }), [800, 600]);
  assert.deepEqual(sizeOf(4000, 3000, { width: 1000, height: 1000 }), [1000, 750]);
  assert.deepEqual(sizeOf(3000, 4000, { width: 1000, height: 1000 }), [750, 1000]);
  assert.deepEqual(sizeOf(800, 600, { width: 1600 }), [800, 600]);
  assert.deepEqual(sizeOf(800, 600, { width: 1600, upscale: true }), [1600, 1200]);
  assert.deepEqual(sizeOf(1001, 333, { width: 100 }), [100, 33]);
  assert.deepEqual(sizeOf(10000, 3, { width: 10 }), [10, 1]);
  const p = place(4000, 3000, { width: 1600 });
  assert.deepEqual([p.sx, p.sy, p.sw, p.sh, p.dx, p.dy, p.dw, p.dh, p.limited], [0, 0, 4000, 3000, 0, 0, 1600, 1200, false]);
});

test("fit 'cover': exactly the size, cut evenly from both sides", () => {
  let p = place(4000, 3000, { width: 1000, height: 1000, fit: 'cover' });
  assert.deepEqual([p.width, p.height, p.sx, p.sy, p.sw, p.sh, p.dw, p.dh, p.limited], [1000, 1000, 500, 0, 3000, 3000, 1000, 1000, false]);
  p = place(3000, 4000, { width: 1200, height: 600, fit: 'cover' });
  assert.deepEqual([p.width, p.height, p.sx, p.sy, p.sw, p.sh, p.limited], [1200, 600, 0, 1250, 3000, 1500, false]);
  // Too small and no upscaling: cut to the proportions at the image's own scale.
  p = place(800, 600, { width: 1000, height: 1000, fit: 'cover' });
  assert.deepEqual([p.width, p.height, p.sx, p.sy, p.sw, p.sh, p.dw, p.dh, p.limited], [600, 600, 100, 0, 600, 600, 600, 600, true]);
  p = place(2000, 600, { width: 1000, height: 1000, fit: 'cover' });
  assert.deepEqual([p.width, p.height, p.sx, p.sw, p.sh, p.limited], [600, 600, 700, 600, 600, true]);
  p = place(800, 600, { width: 1000, height: 1000, fit: 'cover', upscale: true });
  assert.deepEqual([p.width, p.height, p.sx, p.sw, p.sh, p.limited], [1000, 1000, 100, 600, 600, false]);
  // The same size as asked: nothing to do and nothing to warn about.
  p = place(800, 600, { width: 800, height: 600, fit: 'cover' });
  assert.deepEqual([p.width, p.height, p.sx, p.sy, p.sw, p.sh, p.limited], [800, 600, 0, 0, 800, 600, false]);
});

test("fit 'contain': exactly the size, the whole image in the middle", () => {
  let p = place(4000, 3000, { width: 1000, height: 1000, fit: 'contain' });
  assert.deepEqual([p.width, p.height, p.sw, p.sh, p.dx, p.dy, p.dw, p.dh, p.limited], [1000, 1000, 4000, 3000, 0, 125, 1000, 750, false]);
  p = place(3000, 4000, { width: 1000, height: 1000, fit: 'contain' });
  assert.deepEqual([p.dx, p.dy, p.dw, p.dh], [125, 0, 750, 1000]);
  // A small image keeps its own size unless upscaling is allowed.
  p = place(200, 100, { width: 1000, height: 1000, fit: 'contain' });
  assert.deepEqual([p.width, p.height, p.dx, p.dy, p.dw, p.dh], [1000, 1000, 400, 450, 200, 100]);
  p = place(200, 100, { width: 1000, height: 1000, fit: 'contain', upscale: true });
  assert.deepEqual([p.dx, p.dy, p.dw, p.dh], [0, 250, 1000, 500]);
});

test('no size is ever zero or outside the source, whatever the proportions', () => {
  const fits = ['inside', 'cover', 'contain'] as const;
  let seed = 9;
  const rnd = (max: number): number => 1 + ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) % max);
  for (let i = 0; i < 20000; i++) {
    const w = rnd(i % 3 ? 5000 : 12);
    const h = rnd(i % 5 ? 5000 : 12);
    const resize = { width: rnd(i % 7 ? 3000 : 5), height: rnd(i % 2 ? 3000 : 5), fit: fits[i % 3], upscale: i % 4 === 0 };
    const p = place(w, h, resize);
    const label = `${w}x${h} ${JSON.stringify(resize)} -> ${JSON.stringify(p)}`;
    assert.ok(Number.isInteger(p.width) && Number.isInteger(p.height) && p.width >= 1 && p.height >= 1, label);
    assert.ok(p.sx >= 0 && p.sy >= 0 && p.sw > 0 && p.sh > 0 && p.sx + p.sw <= w + 1e-9 && p.sy + p.sh <= h + 1e-9, label);
    assert.ok(p.dx >= 0 && p.dy >= 0 && p.dw >= 1 && p.dh >= 1 && p.dx + p.dw <= p.width && p.dy + p.dh <= p.height, label);
    if (resize.fit !== 'inside' && !p.limited) assert.deepEqual([p.width, p.height], [resize.width, resize.height], label);
    if (resize.fit === 'inside') assert.ok(p.width <= resize.width && p.height <= resize.height || (p.width === 1 || p.height === 1), label);
    if (!resize.upscale) assert.ok(p.dw <= Math.max(1, Math.ceil(p.sw)) && p.dh <= Math.max(1, Math.ceil(p.sh)), label);
    // What is drawn keeps the proportions of what is taken, to within a pixel of rounding.
    assert.ok(Math.abs(p.dh - (p.sh * p.dw) / p.sw) <= 1.01 || Math.abs(p.dw - (p.sw * p.dh) / p.sh) <= 1.01, label);
  }
});

test('convertImages: order, one bad file does not stop the rest, wrong options stop at once', async () => {
  const notAnImage = new Blob([new Uint8Array([1, 2, 3])]);
  // Wrong options: thrown by the call itself, before the loop.
  assert.throws(() => convertImages([notAnImage], { to: 'gif' } as unknown as ConvertOptions), { code: 'invalid-options' });
  assert.throws(() => convertImages([notAnImage], { to: 'webp', resize: { fit: 'cover' } } as ConvertOptions), { code: 'invalid-options' });
  assert.throws(() => convertImages(5 as unknown as Blob[], { to: 'webp' }), { code: 'invalid-options' });
  assert.throws(() => convertImages(notAnImage as unknown as Blob[], { to: 'webp' }), { code: 'invalid-options' });
  assert.throws(() => convertImages('a.jpg' as unknown as Blob[], { to: 'webp' }), { code: 'invalid-options' });

  // Node has no image decoder, so every input fails, each on its own.
  const inputs = [notAnImage, 'photo.jpg' as unknown as Blob, new Blob(['x'])];
  const items: ConvertedItem[] = [];
  for await (const item of convertImages(inputs, { to: 'webp' })) items.push(item);
  assert.deepEqual(items.map((item) => item.source), inputs);
  assert.deepEqual(items.map((item) => item.error?.code), ['decode-failed', 'invalid-options', 'decode-failed']);
  assert.ok(items.every((item) => item.file === undefined));

  // Array-likes such as a FileList work, and an empty list ends at once.
  const listLike = { length: 2, 0: notAnImage, 1: notAnImage } as ArrayLike<Blob>;
  let count = 0;
  for await (const item of convertImages(listLike, { to: 'png' })) count += item.error ? 1 : 0;
  assert.equal(count, 2);
  for await (const _ of convertImages([], { to: 'png' })) assert.fail('nothing to yield');

  // Leaving the loop stops the work: the later inputs are never touched.
  const touched = [0, 0, 0];
  // Node has no image decoder, so a conversion ends early; what it does look at is the Blob's own properties.
  const watched = [0, 1, 2].map(
    (index) =>
      new Proxy(new Blob([new Uint8Array([1])]), {
        get: (blob, key) => {
          touched[index]++;
          const value: unknown = Reflect.get(blob, key, blob);
          return typeof value === 'function' ? value.bind(blob) : value;
        },
      }),
  );
  let seen = 0;
  for await (const _ of convertImages(watched, { to: 'webp' })) {
    seen++;
    break;
  }
  assert.equal(seen, 1);
  assert.ok(touched[0] > 0, 'the first input was read');
  assert.deepEqual(touched.slice(1), [0, 0], 'the later inputs were not read');

  // An abort ends the loop with 'aborted', also when it happens between two files.
  const controller = new AbortController();
  const got: ConvertedItem[] = [];
  await assert.rejects(async () => {
    for await (const item of convertImages([notAnImage, notAnImage, notAnImage], { to: 'webp', signal: controller.signal })) {
      got.push(item);
      controller.abort();
    }
  }, { code: 'aborted' });
  assert.equal(got.length, 1);
});

test('callers without type checking get invalid-options, not a TypeError or a decode error', async () => {
  // Keys every object inherits are not formats.
  assert.equal(await codeOf({ to: 'toString' }), 'invalid-options');
  assert.equal(await codeOf({ to: 'constructor' }), 'invalid-options');
  assert.equal(await codeOf('webp'), 'invalid-options');
  assert.equal(await codeOf({ to: 'webp', quality: '80' }), 'invalid-options');
  assert.equal(await codeOf({ to: 'webp', quality: null }), 'invalid-options');
  assert.equal(await codeOf({ to: 'webp', signal: {} }), 'invalid-options');
  assert.equal(await codeOf({ to: 'webp', signal: null }), 'invalid-options');

  const { readMetadata, editMetadata, stripMetadata } = await import('../../src/index.ts');
  const sources: unknown[] = ['photo.jpg', null, undefined, new ArrayBuffer(8), new Uint8Array(8), { src: 'photo.jpg' }];
  for (const source of sources) {
    const calls = [
      () => convertImage(source as Blob, { to: 'webp' }),
      () => readMetadata(source as Blob),
      () => editMetadata(source as Blob, { author: 'x' }),
      () => stripMetadata(source as Blob),
    ];
    for (const call of calls) {
      await assert.rejects(call, (error: unknown) => {
        assert.ok(error instanceof ImageRecodeError, `expected ImageRecodeError, got ${String(error)}`);
        assert.equal(error.code, 'invalid-options');
        assert.match(error.message, /File or a Blob/);
        return true;
      });
    }
  }
});
