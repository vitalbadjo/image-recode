// The state behind the React hook, driven by a fake conversion so that every
// order of finishing, failing, cancelling and replacing can be played out,
// and the hook's first render.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { createConversion, type ConversionState } from '../../src/conversion.ts';
import { ImageRecodeError, type ConvertOptions, type ConvertResult } from '../../src/index.ts';
import { useConvertImage } from '../../src/react.ts';

const blob = new Blob([new Uint8Array([1, 2, 3])]);
const done = (name: string): ConvertResult => ({ file: new File(['x'], name), encoder: 'native', warnings: [] });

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
  const options: ConvertOptions = { to: 'jpeg', quality: 70, resize: { width: 10, height: 10, fit: 'cover' } };
  const before = JSON.stringify(options);
  const promise = conversion.convert(blob, options);
  assert.deepEqual({ ...calls[0].options, signal: undefined }, { ...options, signal: undefined });
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.equal(JSON.stringify(options), before);
  calls[0].finish(done('a.jpg'));
  await promise;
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
