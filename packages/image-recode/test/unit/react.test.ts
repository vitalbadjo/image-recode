// The state behind the React hook, driven by a fake conversion so that every
// order of finishing, failing, cancelling and replacing can be played out,
// and the hook's first render.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { createBatch, createConversion, type BatchState, type ConversionState } from '../../src/conversion.ts';
import { ImageRecodeError, type convertImages, type ConvertOptions, type ConvertResult, type ConvertedItem } from '../../src/index.ts';
import { useConvertImage, useConvertImages } from '../../src/react.ts';

const blob = new Blob([new Uint8Array([1, 2, 3])]);
const done = (name: string): ConvertResult => ({ file: new File(['x'], name), encoder: 'native', warnings: [], width: 1, height: 1, quality: 80 });

/** A conversion that finishes when the test says so, and stops on its signal as the real one does. */
function fake() {
  const calls: { options: ConvertOptions; finish: (result: ConvertResult) => void; fail: (error: unknown) => void }[] = [];
  const run = (_source: Blob, options: ConvertOptions): Promise<ConvertResult> =>
    new Promise((resolve, reject) => {
      calls.push({ options, finish: resolve, fail: reject });
      const stop = (): void => reject(new ImageRecodeError('aborted', 'The conversion was aborted.'));
      if (options.signal?.aborted) stop();
      else options.signal?.addEventListener('abort', stop);
    });
  const states: ConversionState[] = [];
  const conversion = createConversion((state) => states.push(state), run);
  return { calls, states, conversion, statuses: () => states.map((s) => s.status) };
}

test('starts idle; a conversion goes converting, then done with the result', async () => {
  const { calls, conversion, statuses } = fake();
  assert.deepEqual(conversion.state(), { status: 'idle', result: undefined, error: undefined });
  const promise = conversion.convert(blob, { to: 'webp', resize: { width: 800 } });
  assert.equal(conversion.state().status, 'converting');
  const result = done('a.webp');
  calls[0].finish(result);
  assert.equal(await promise, result);
  assert.deepEqual(statuses(), ['converting', 'done']);
  assert.equal(conversion.state().result, result);
});

test('the options reach the conversion unchanged, with a signal of its own', async () => {
  const { calls, conversion } = fake();
  const options: ConvertOptions = { to: 'jpeg', quality: 70, resize: { width: 10, height: 10, fit: 'cover' }, maxBytes: 50_000 };
  const before = JSON.stringify(options);
  const promise = conversion.convert(blob, options);
  assert.deepEqual({ ...calls[0].options, signal: undefined }, { ...options, signal: undefined });
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.equal(JSON.stringify(options), before);
  calls[0].finish(done('a.jpg'));
  await promise;
});

test('maxBytes: the size and quality of the result are in the state; over-limit is an error, not a cancel', async () => {
  const { calls, conversion } = fake();
  const first = conversion.convert(blob, { to: 'webp', maxBytes: 100_000 });
  calls[0].finish({ file: new File(['x'], 'a.webp'), encoder: 'own', warnings: [], width: 1200, height: 900, quality: 64 });
  await first;
  const { result } = conversion.state();
  assert.deepEqual([result?.width, result?.height, result?.quality], [1200, 900, 64]);
  const second = conversion.convert(blob, { to: 'png', maxBytes: 10 });
  calls[1].fail(new ImageRecodeError('over-limit', 'The image does not fit into 10 bytes.'));
  assert.equal(await second, undefined);
  assert.deepEqual([conversion.state().status, conversion.state().error?.code], ['error', 'over-limit']);
});

test('a failure is kept in the state and the promise resolves with nothing', async () => {
  const { calls, conversion, statuses } = fake();
  const first = conversion.convert(blob, { to: 'webp' });
  calls[0].fail(new ImageRecodeError('decode-failed', 'not an image'));
  assert.equal(await first, undefined);
  assert.equal(conversion.state().error?.code, 'decode-failed');
  assert.deepEqual(statuses(), ['converting', 'error']);

  // Anything else that is thrown is wrapped; the next conversion clears the error.
  const second = conversion.convert(blob, { to: 'webp' });
  assert.equal(conversion.state().error, undefined);
  calls[1].fail(new TypeError('boom'));
  assert.equal(await second, undefined);
  const { error } = conversion.state();
  assert.ok(error instanceof ImageRecodeError && error.code === 'encode-failed' && error.cause instanceof TypeError);
});

test('cancel stops the work, goes back to idle and a late result changes nothing', async () => {
  const { calls, conversion, statuses } = fake();
  conversion.cancel(); // nothing running: no state change
  assert.deepEqual(statuses(), []);
  const promise = conversion.convert(blob, { to: 'webp' });
  conversion.cancel();
  assert.equal(calls[0].options.signal?.aborted, true);
  calls[0].finish(done('late.webp'));
  assert.equal(await promise, undefined);
  assert.deepEqual(statuses(), ['converting', 'idle']);
  assert.equal(conversion.state().result, undefined);
});

test('a new conversion replaces the running one', async () => {
  const { calls, conversion, statuses } = fake();
  const first = conversion.convert(blob, { to: 'webp' });
  const second = conversion.convert(blob, { to: 'png' });
  assert.equal(calls[0].options.signal?.aborted, true);
  assert.equal(calls[1].options.signal?.aborted, false);
  assert.equal(await first, undefined);
  assert.equal(conversion.state().status, 'converting');
  const result = done('b.png');
  calls[1].finish(result);
  assert.equal(await second, result);
  assert.deepEqual(statuses(), ['converting', 'converting', 'done']);
});

test("the caller's own signal cancels too, and that is not an error", async () => {
  const { calls, conversion, statuses } = fake();
  const controller = new AbortController();
  const promise = conversion.convert(blob, { to: 'webp', signal: controller.signal });
  controller.abort();
  assert.equal(calls[0].options.signal?.aborted, true);
  assert.equal(await promise, undefined);
  assert.deepEqual(statuses(), ['converting', 'idle']);

  // Already aborted before the call.
  const again = conversion.convert(blob, { to: 'webp', signal: controller.signal });
  assert.equal(await again, undefined);
  assert.equal(conversion.state().status, 'idle');
});

test('with the real conversion: wrong options and a file that is no image end as errors', async () => {
  const states: ConversionState[] = [];
  const conversion = createConversion((state) => states.push(state));
  assert.equal(await conversion.convert(blob, { to: 'gif' } as unknown as ConvertOptions), undefined);
  assert.equal(conversion.state().error?.code, 'invalid-options');
  assert.equal(await conversion.convert(blob, undefined as unknown as ConvertOptions), undefined);
  assert.equal(conversion.state().error?.code, 'invalid-options');
  // Node has no image decoder.
  assert.equal(await conversion.convert(blob, { to: 'webp' }), undefined);
  assert.equal(conversion.state().error?.code, 'decode-failed');
});

test('the hook renders idle and nothing runs until convert is called', () => {
  let seen: ReturnType<typeof useConvertImage> | undefined;
  const Probe = (): null => {
    // A new options object on every render, as inline options are; it starts nothing.
    const options = { to: 'webp', resize: { width: 100 } };
    void options;
    seen = useConvertImage();
    return null;
  };
  renderToString(createElement(Probe));
  assert.ok(seen);
  assert.deepEqual([seen.status, seen.result, seen.error], ['idle', undefined, undefined]);
  assert.equal(typeof seen.convert, 'function');
  assert.equal(typeof seen.cancel, 'function');
});

// --- Several files.

/** A batch whose files finish when the test says so; it stops on its signal as the real one does. */
function fakeBatch() {
  const calls: { options: ConvertOptions; sources: Blob[]; next: (item: ConvertedItem) => void }[] = [];
  const run = ((sources: Blob[], options: ConvertOptions) => {
    if (!Array.isArray(sources)) throw new ImageRecodeError('invalid-options', 'The images must be an array or a FileList.');
    if (!options || !('to' in options) || (options.to as string) === 'gif') throw new ImageRecodeError('invalid-options', 'bad options');
    const queue: ConvertedItem[] = [];
    let wake: (() => void) | undefined;
    calls.push({ options, sources, next: (item) => (queue.push(item), wake?.()) });
    options.signal?.addEventListener('abort', () => wake?.());
    return (async function* () {
      for (let i = 0; i < sources.length; i++) {
        while (!queue.length && !options.signal?.aborted) await new Promise<void>((resolve) => (wake = resolve));
        if (options.signal?.aborted) throw new ImageRecodeError('aborted', 'The conversion was aborted.');
        yield queue.shift() as ConvertedItem;
      }
    })();
  }) as unknown as typeof convertImages;
  const states: BatchState[] = [];
  const batch = createBatch((state) => states.push(state), run);
  return { calls, states, batch, statuses: () => states.map((s) => `${s.status} ${s.done}/${s.total}`) };
}
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const files = [new Blob(['a']), new Blob(['b']), new Blob(['c'])];
const ok = (source: Blob, name: string): ConvertedItem => ({ source, ...done(name) });
const bad = (source: Blob): ConvertedItem => ({ source, error: new ImageRecodeError('decode-failed', 'not an image') });

test('a batch fills items in order, counts them, and a failed file does not stop the rest', async () => {
  const { calls, batch, statuses, states } = fakeBatch();
  assert.deepEqual(batch.state(), { status: 'idle', items: [], done: 0, total: 0, error: undefined });
  const promise = batch.convert(files, { to: 'webp', resize: { width: 300 } });
  await tick();
  assert.deepEqual([batch.state().status, batch.state().done, batch.state().total], ['converting', 0, 3]);
  calls[0].next(ok(files[0], 'a.webp'));
  await tick();
  assert.equal(batch.state().items.length, 1);
  calls[0].next(bad(files[1]));
  calls[0].next(ok(files[2], 'c.webp'));
  const items = await promise;
  assert.deepEqual(items?.map((item) => item.source), files);
  assert.deepEqual(items?.map((item) => item.file?.name ?? item.error?.code), ['a.webp', 'decode-failed', 'c.webp']);
  assert.equal(batch.state().status, 'done');
  assert.equal(batch.state().error, undefined);
  assert.deepEqual(statuses(), ['converting 0/0', 'converting 0/3', 'converting 1/3', 'converting 2/3', 'converting 3/3', 'done 3/3']);
  // Every state has a new items array, so a component sees the change.
  assert.notEqual(states[2].items, states[3].items);
});

test('maxBytes in a batch: the option reaches every file, each item has its size and quality, over-limit stays with its file', async () => {
  const { calls, batch } = fakeBatch();
  const promise = batch.convert(files.slice(0, 2), { to: 'jpeg', maxBytes: 200_000 });
  await tick();
  assert.equal(calls[0].options.maxBytes, 200_000);
  calls[0].next(ok(files[0], 'a.jpg'));
  calls[0].next({ source: files[1], error: new ImageRecodeError('over-limit', 'The image does not fit into 200000 bytes.') });
  const items = await promise;
  assert.deepEqual([items?.[0].width, items?.[0].height, items?.[0].quality], [1, 1, 80]);
  assert.equal(items?.[1].error?.code, 'over-limit');
  assert.equal(batch.state().status, 'done');
  assert.equal(batch.state().error, undefined);
});

test('cancel keeps the files that are ready and goes back to idle', async () => {
  const { calls, batch } = fakeBatch();
  batch.cancel(); // nothing running
  const promise = batch.convert(files, { to: 'webp' });
  await tick();
  calls[0].next(ok(files[0], 'a.webp'));
  await tick();
  batch.cancel();
  assert.equal(calls[0].options.signal?.aborted, true);
  calls[0].next(ok(files[1], 'late.webp'));
  assert.equal(await promise, undefined);
  const { status, items, done: ready, total, error } = batch.state();
  assert.deepEqual([status, items.map((item) => item.file?.name), ready, total, error], ['idle', ['a.webp'], 1, 3, undefined]);
});

test('a new batch replaces the running one and starts with an empty list', async () => {
  const { calls, batch } = fakeBatch();
  const first = batch.convert(files, { to: 'webp' });
  await tick();
  calls[0].next(ok(files[0], 'a.webp'));
  await tick();
  const second = batch.convert([files[2]], { to: 'png' });
  assert.equal(calls[0].options.signal?.aborted, true);
  assert.deepEqual([batch.state().items.length, batch.state().done], [0, 0]);
  assert.equal(await first, undefined);
  await tick();
  calls[1].next(ok(files[2], 'c.png'));
  assert.deepEqual((await second)?.map((item) => item.file?.name), ['c.png']);
  assert.deepEqual([batch.state().status, batch.state().done, batch.state().total], ['done', 1, 1]);
});

test('wrong options or a wrong list stop the batch at once, as an error of the batch', async () => {
  const { batch } = fakeBatch();
  assert.equal(await batch.convert(files, { to: 'gif' } as unknown as ConvertOptions), undefined);
  assert.deepEqual([batch.state().status, batch.state().error?.code, batch.state().items.length], ['error', 'invalid-options', 0]);
  assert.equal(await batch.convert('a.jpg' as unknown as Blob[], { to: 'webp' }), undefined);
  assert.equal(batch.state().error?.code, 'invalid-options');
  assert.equal(await batch.convert(files[0] as unknown as Blob[], { to: 'webp' }), undefined);
  assert.equal(batch.state().error?.code, 'invalid-options');
});

test("the caller's own signal cancels a batch, a FileList-like list works, an empty list is done at once", async () => {
  const { calls, batch } = fakeBatch();
  const controller = new AbortController();
  const promise = batch.convert({ length: 2, 0: files[0], 1: files[1] } as ArrayLike<Blob>, { to: 'webp', signal: controller.signal });
  await tick();
  assert.equal(batch.state().total, 2);
  calls[0].next(ok(files[0], 'a.webp'));
  await tick();
  controller.abort();
  assert.equal(await promise, undefined);
  assert.deepEqual([batch.state().status, batch.state().done, batch.state().error], ['idle', 1, undefined]);
  assert.deepEqual(await batch.convert([], { to: 'webp' }), []);
  assert.deepEqual([batch.state().status, batch.state().total], ['done', 0]);
});

test('with the real conversion: every file is tried and reported, wrong options are an error', async () => {
  const batch = createBatch(() => undefined);
  // Node has no image decoder, so each file fails on its own.
  const items = await batch.convert(files, { to: 'webp' });
  assert.deepEqual(items?.map((item) => item.error?.code), ['decode-failed', 'decode-failed', 'decode-failed']);
  assert.deepEqual([batch.state().status, batch.state().done, batch.state().total], ['done', 3, 3]);
  assert.equal(await batch.convert(files, { to: 'webp', resize: { fit: 'cover' } } as ConvertOptions), undefined);
  assert.equal(batch.state().error?.code, 'invalid-options');
  assert.equal(await batch.convert(5 as unknown as Blob[], { to: 'webp' }), undefined);
  assert.equal(batch.state().error?.code, 'invalid-options');
});

test('the batch hook renders idle with an empty list', () => {
  let seen: ReturnType<typeof useConvertImages> | undefined;
  const Probe = (): null => {
    seen = useConvertImages();
    return null;
  };
  renderToString(createElement(Probe));
  assert.ok(seen);
  assert.deepEqual([seen.status, seen.items, seen.done, seen.total, seen.error], ['idle', [], 0, 0, undefined]);
  assert.deepEqual(Object.keys(seen).sort(), ['cancel', 'convert', 'done', 'error', 'items', 'status', 'total']);
});
