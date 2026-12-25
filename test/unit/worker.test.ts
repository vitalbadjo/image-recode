// The page side of the encoder worker, driven by a fake Worker so that every
// ordering of "ready", "done", crash and abort can be played out in Node.

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { ImageRecodeError } from '../../src/errors.ts';
import { offThread } from '../../src/offthread.ts';
import { detectFormat } from '../../src/signature.ts';
import { encodeOffThread } from '../../src/webp/client.ts';
import { encodeWebp } from '../../src/webp/encode.ts';
import type { EncodeRequest, WorkerMessage } from '../../src/webp/protocol.ts';
import { makeImage } from '../fixtures/synthetic.ts';

class FakeWorker {
  static instances: FakeWorker[] = [];
  static failOnConstruct = false;
  onmessage: ((event: { data: WorkerMessage }) => void) | null = null;
  onerror: ((event: { preventDefault?: () => void }) => void) | null = null;
  terminated = false;
  requests: EncodeRequest[] = [];
  transfers: unknown[][] = [];
  url: URL;
  options: { type?: string };

  constructor(url: URL, options: { type?: string }) {
    this.url = url;
    this.options = options;
    if (FakeWorker.failOnConstruct) throw new Error('blocked by Content-Security-Policy');
    FakeWorker.instances.push(this);
  }

  postMessage(request: EncodeRequest, transfer: unknown[] = []): void {
    this.requests.push(request);
    this.transfers.push(transfer);
  }

  terminate(): void {
    this.terminated = true;
  }

  /** Deliver a message from the worker side. */
  send(message: WorkerMessage): void {
    this.onmessage?.({ data: message });
  }

  /** Do what the real worker does with the request it was given. */
  finish(): void {
    const { buffer, width, height, quality } = this.requests[0];
    const out = encodeWebp({ data: new Uint8Array(buffer), width, height }, { quality });
    this.send({ type: 'done', buffer: out.buffer as ArrayBuffer });
  }
}

const scope = globalThis as { Worker?: unknown };
const original = scope.Worker;
function install(): void {
  FakeWorker.instances = [];
  FakeWorker.failOnConstruct = false;
  scope.Worker = FakeWorker;
}
afterEach(() => {
  scope.Worker = original;
});

const image = makeImage('scene', 40, 24);
const pixels = (): Uint8ClampedArray => new Uint8ClampedArray(image.data);
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ImageRecodeError, String(error));
    return error.code;
  }
  return 'resolved';
}

test('the worker is a module worker next to the client and gets the pixels only when ready', async () => {
  install();
  const promise = encodeOffThread(pixels(), 40, 24, 80, undefined);
  const [worker] = FakeWorker.instances;
  assert.match(worker.url.href, /\/webp\/worker\.js$/);
  assert.equal(worker.options.type, 'module');
  assert.equal(worker.requests.length, 0, 'nothing is sent before the worker reports ready');
  worker.send({ type: 'ready' });
  assert.equal(worker.requests.length, 1);
  assert.equal(worker.transfers[0][0], worker.requests[0].buffer, 'the pixel buffer is transferred, not copied');
  worker.finish();
  const bytes = await promise;
  assert.equal(detectFormat(bytes), 'webp');
  assert.deepEqual(bytes, encodeWebp(image, { quality: 80 }));
  assert.ok(worker.terminated, 'the worker is shut down after use');
});

test('abort while the worker is encoding stops it at once', async () => {
  install();
  const controller = new AbortController();
  const promise = encodeOffThread(pixels(), 40, 24, 80, controller.signal);
  const [worker] = FakeWorker.instances;
  worker.send({ type: 'ready' });
  assert.equal(worker.terminated, false);
  controller.abort(new Error('navigated away'));
  assert.ok(worker.terminated, 'terminate() is called synchronously');
  try {
    await promise;
    assert.fail('should have rejected');
  } catch (error) {
    assert.ok(error instanceof ImageRecodeError);
    assert.equal(error.code, 'aborted');
    assert.equal((error.cause as Error).message, 'navigated away');
  }
  // A late answer from the dead worker changes nothing.
  assert.doesNotThrow(() => worker.finish());
});

test('abort before the worker has loaded never hands it the pixels', async () => {
  install();
  const controller = new AbortController();
  const data = pixels();
  const promise = encodeOffThread(data, 40, 24, 80, controller.signal);
  controller.abort();
  assert.equal(await codeOf(promise), 'aborted');
  const [worker] = FakeWorker.instances;
  assert.ok(worker.terminated);
  worker.send({ type: 'ready' });
  assert.equal(worker.requests.length, 0);
  assert.equal(data.length, 40 * 24 * 4, 'the caller still owns the pixels');
});

test('a finished conversion no longer listens to the signal', async () => {
  install();
  const controller = new AbortController();
  const promise = encodeOffThread(pixels(), 40, 24, 80, controller.signal);
  const [worker] = FakeWorker.instances;
  worker.send({ type: 'ready' });
  worker.finish();
  await promise;
  assert.doesNotThrow(() => controller.abort());
});

test('a worker that cannot be created falls back to the main thread', async () => {
  install();
  FakeWorker.failOnConstruct = true;
  const bytes = await encodeOffThread(pixels(), 40, 24, 80, undefined);
  assert.deepEqual(bytes, encodeWebp(image, { quality: 80 }));
});

test('a worker that fails to load falls back to the main thread', async () => {
  install();
  const promise = encodeOffThread(pixels(), 40, 24, 80, undefined);
  const [worker] = FakeWorker.instances;
  worker.onerror?.({});
  assert.deepEqual(await promise, encodeWebp(image, { quality: 80 }));
  assert.ok(worker.terminated);
});

test('a crash or an error after the pixels were handed over is encode-failed', async () => {
  install();
  const crashed = encodeOffThread(pixels(), 40, 24, 80, undefined);
  FakeWorker.instances[0].send({ type: 'ready' });
  FakeWorker.instances[0].onerror?.({});
  assert.equal(await codeOf(crashed), 'encode-failed');

  const failed = encodeOffThread(pixels(), 40, 24, 80, undefined);
  FakeWorker.instances[1].send({ type: 'ready' });
  FakeWorker.instances[1].send({ type: 'error', message: 'out of memory' });
  assert.equal(await codeOf(failed), 'encode-failed');
  await tick();
});

// --- The main-thread path of the shared helper.

const noWorker = (): Worker => {
  throw new Error('blocked by Content-Security-Policy');
};
const request = (): { buffer: ArrayBuffer } => ({ buffer: new ArrayBuffer(4) });

test('an abort while the job runs on the main thread ends as aborted, not as a file', async () => {
  const controller = new AbortController();
  const slow = async (): Promise<Uint8Array> => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return Uint8Array.of(1, 2, 3);
  };
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(offThread(noWorker, request(), slow, controller.signal, 'job'), (error: unknown) => {
    assert.ok(error instanceof ImageRecodeError);
    assert.equal(error.code, 'aborted');
    return true;
  });
  // Without an abort the same job gives its result.
  assert.deepEqual(await offThread(noWorker, request(), slow, undefined, 'job'), Uint8Array.of(1, 2, 3));
});

test('a failure on the main thread is the library error whichever way the worker was lost', async () => {
  const broken = (): Promise<Uint8Array> => {
    throw new TypeError('boom');
  };
  await assert.rejects(offThread(noWorker, request(), broken, undefined, 'job'), (error: unknown) => {
    assert.ok(error instanceof ImageRecodeError, String(error));
    assert.equal(error.code, 'encode-failed');
    assert.ok(error.cause instanceof TypeError);
    return true;
  });
  // An error of the library's own keeps its code.
  const own = (): Promise<Uint8Array> => Promise.reject(new ImageRecodeError('too-large', 'too large'));
  await assert.rejects(offThread(noWorker, request(), own, undefined, 'job'), (error: unknown) => {
    assert.ok(error instanceof ImageRecodeError);
    assert.equal(error.code, 'too-large');
    return true;
  });
});
