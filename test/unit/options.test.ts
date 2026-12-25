// The parts of convertImage that run before any browser API is touched.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ImageRecodeError, convertImage, type ConvertOptions } from '../../src/index.ts';
import { fitWidth } from '../../src/native.ts';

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
  assert.equal(await codeOf({ to: 'avif' }), 'invalid-options');
  assert.equal(await codeOf({}), 'invalid-options');
  assert.equal(await codeOf(undefined), 'invalid-options');
  assert.equal(await codeOf({ to: 'webp', quality: 101 }), 'invalid-options');
  assert.equal(await codeOf({ to: 'webp', quality: -1 }), 'invalid-options');
  assert.equal(await codeOf({ to: 'jpeg', quality: Number.NaN }), 'invalid-options');
  assert.equal(await codeOf({ to: 'png', maxWidth: 0 }), 'invalid-options');
  assert.equal(await codeOf({ to: 'png', maxWidth: 10.5 }), 'invalid-options');
  assert.equal(await codeOf({ to: 'png', metadata: 'everything' }), 'invalid-options');
});

test('background is a colour string and only for JPEG', async () => {
  assert.equal(await codeOf({ to: 'webp', background: '#fff' }), 'invalid-options');
  assert.equal(await codeOf({ to: 'png', background: '#fff' }), 'invalid-options');
  assert.equal(await codeOf({ to: 'jpeg', background: '' }), 'invalid-options');
  assert.equal(await codeOf({ to: 'jpeg', background: 0xffffff }), 'invalid-options');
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

test('fitWidth only ever shrinks and keeps the aspect ratio', () => {
  assert.deepEqual(fitWidth(4000, 3000, 1600), { width: 1600, height: 1200 });
  assert.deepEqual(fitWidth(800, 600, 1600), { width: 800, height: 600 });
  assert.deepEqual(fitWidth(800, 600, undefined), { width: 800, height: 600 });
  assert.deepEqual(fitWidth(1001, 333, 100), { width: 100, height: 33 });
  assert.deepEqual(fitWidth(10000, 3, 10), { width: 10, height: 1 });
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
