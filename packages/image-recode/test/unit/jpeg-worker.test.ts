// The page side of the JPEG encoder, driven by a fake Worker. Unlike WebP,
// JPEG has the browser's own encoder to fall back on, so a worker that cannot
// start ends in "no bytes" and not in encoding on the page's thread.

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { ImageRecodeError } from '../../src/errors.ts';
import { encodeOffThread, encodeSurface } from '../../src/jpeg/client.ts';
import { encodeJpeg } from '../../src/jpeg/encode.ts';
import type { EncodeRequest, WorkerMessage } from '../../src/jpeg/protocol.ts';
import type { Surface } from '../../src/native.ts';
import { detectFormat } from '../../src/signature.ts';
import { makeImage } from '../fixtures/synthetic.ts';

class FakeWorker {
  static instances: FakeWorker[] = [];
  static failOnConstruct = false;
  onmessage: ((event: { data: WorkerMessage }) => void) | null = null;
  onerror: ((event: { preventDefault?: () => void }) => void) | null = null;
  terminated = false;
  requests: EncodeRequest[] = [];
  url: URL;
  options: { type?: string };

  constructor(url: URL, options: { type?: string }) {
    this.url = url;
    this.options = options;
    if (FakeWorker.failOnConstruct) throw new Error('blocked by Content-Security-Policy');
    FakeWorker.instances.push(this);
  }

  postMessage(request: EncodeRequest): void {
    this.requests.push(request);
  }

  terminate(): void {
    this.terminated = true;
  }

  send(message: WorkerMessage): void {
    this.onmessage?.({ data: message });
  }

  /** Do what the real worker does with the request it was given. */
  finish(): void {
    const { buffer, width, height, quality, full } = this.requests[0];
    const out = encodeJpeg({ data: new Uint8Array(buffer), width, height }, { quality, chroma: full ? '4:4:4' : '4:2:0' });
    this.send({ type: 'done', buffer: out.slice().buffer });
  }
}

const scope = globalThis as { Worker?: unknown };
const original = scope.Worker;
function install(fail = false): void {
  FakeWorker.instances = [];
  FakeWorker.failOnConstruct = fail;
  scope.Worker = FakeWorker;
}
afterEach(() => {
  scope.Worker = original;
});

const image = makeImage('scene', 40, 24);
const pixels = (): Uint8ClampedArray => new Uint8ClampedArray(image.data);
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
/** As much of a canvas as the encoder's page side touches. */
const surface = (read: () => Uint8ClampedArray = pixels): Surface =>
  ({ width: 40, height: 24, context: { getImageData: () => ({ data: read() }) } }) as unknown as Surface;

test('the worker is a module worker next to the client and returns the file the encoder writes', async () => {
  install();
  for (const full of [false, true]) {
    const promise = encodeOffThread(pixels(), 40, 24, 70, full, undefined);
    const worker = FakeWorker.instances.at(-1)!;
    assert.match(worker.url.href, /\/jpeg\/worker\.js$/);
    assert.equal(worker.options.type, 'module');
    assert.equal(worker.requests.length, 0, 'nothing is sent before the worker reports ready');
    worker.send({ type: 'ready' });
    assert.equal(worker.requests[0].full, full);
    worker.finish();
    const bytes = await promise;
    assert.equal(detectFormat(bytes), 'jpeg');
    assert.deepEqual(bytes, encodeJpeg(image, { quality: 70, chroma: full ? '4:4:4' : '4:2:0' }));
    assert.ok(worker.terminated, 'the worker is shut down after use');
  }
});

test('the canvas becomes a JPEG blob; chroma picks 4:4:4', async () => {
  install();
  const promise = encodeSurface(surface(), 80, '4:4:4', undefined);
  await tick();
  FakeWorker.instances[0].send({ type: 'ready' });
  FakeWorker.instances[0].finish();
  const blob = await promise;
  assert.ok(blob);
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), encodeJpeg(image, { quality: 80, chroma: '4:4:4' }));
});

test('a worker that cannot be created or loaded leaves the file to the browser', async () => {
  install(true);
  assert.equal((await encodeOffThread(pixels(), 40, 24, 80, false, undefined)).length, 0);
  assert.equal(await encodeSurface(surface(), 80, undefined, undefined), undefined);

  install();
  const promise = encodeSurface(surface(), 80, '4:2:0', undefined);
  await tick();
  FakeWorker.instances[0].onerror?.({}); // the script did not load
  assert.equal(await promise, undefined);
  assert.equal(FakeWorker.instances[0].requests.length, 0, 'the pixels stayed on the page');
});

test('pixels the browser will not hand over leave the file to the browser too', async () => {
  install();
  const unreadable = surface(() => {
    throw new Error('out of memory');
  });
  assert.equal(await encodeSurface(unreadable, 80, undefined, undefined), undefined);
  assert.equal(FakeWorker.instances.length, 0);
});

test('a wrong chroma is invalid-options; a crash after the pixels were handed over is encode-failed', async () => {
  install();
  const codeOf = async (promise: Promise<unknown>): Promise<string> => {
    try {
      await promise;
    } catch (error) {
      assert.ok(error instanceof ImageRecodeError, String(error));
      return error.code;
    }
    return 'resolved';
  };
  for (const chroma of ['4:2:2', '444', 4, null, true, ['4:4:4']]) {
    assert.equal(await codeOf(encodeSurface(surface(), 80, chroma, undefined)), 'invalid-options');
  }
  assert.equal(FakeWorker.instances.length, 0, 'refused before any work');

  const crashed = encodeSurface(surface(), 80, undefined, undefined);
  await tick();
  FakeWorker.instances[0].send({ type: 'ready' });
  FakeWorker.instances[0].onerror?.({});
  assert.equal(await codeOf(crashed), 'encode-failed');

  const garbage = encodeSurface(surface(), 80, undefined, undefined);
  await tick();
  FakeWorker.instances[1].send({ type: 'ready' });
  FakeWorker.instances[1].send({ type: 'done', buffer: Uint8Array.of(1, 2, 3, 4).buffer });
  assert.equal(await codeOf(garbage), 'encode-failed');
});

test('abort stops the worker at once and ends as aborted', async () => {
  install();
  const controller = new AbortController();
  const promise = encodeSurface(surface(), 80, undefined, controller.signal);
  await tick();
  const [worker] = FakeWorker.instances;
  worker.send({ type: 'ready' });
  controller.abort(new Error('navigated away'));
  assert.ok(worker.terminated);
  await assert.rejects(promise, (error: unknown) => error instanceof ImageRecodeError && error.code === 'aborted');

  const already = new AbortController();
  already.abort();
  await assert.rejects(encodeSurface(surface(), 80, undefined, already.signal), (error: unknown) => error instanceof ImageRecodeError && error.code === 'aborted');
});
