// The AVIF encoder as convertImage uses it: bands coded apart and put back
// together, the workers that share them, the alpha picture, EXIF and XMP in
// the file, and large pictures.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { writeBlocks } from '../../../edit-metadata/src/image/container.ts';
import { readExif } from '../../../edit-metadata/src/image/fields.ts';
import { encodeOffThread, MOST_WORKERS, supported } from '../../src/avif/client.ts';
import { levelOf } from '../../src/avif/container.ts';
import { type Av1Module, assemble, bandsOf, encodeAvif, encodeBand, encodePicture, instantiate, settings, pictureFor } from '../../src/avif/encode.ts';
import { editAvif } from '../../src/avif/metadata.ts';
import type { EncodeRequest, WorkerMessage } from '../../src/avif/protocol.ts';
import { ImageRecodeError } from '../../src/errors.ts';
import { parseHeif } from '../../src/heif/boxes.ts';
import { readHeifBlocks } from '../../src/heif/metadata.ts';
import { encodeJpeg } from '../../src/jpeg/encode.ts';
import { carryMetadata } from '../../src/metadata/index.ts';
import { makeImage, type TestImage } from '../fixtures/synthetic.ts';
import { sampleExif, sampleXmp } from '../fixtures/tiff.js';

const dav1d = ((): boolean => {
  try {
    execFileSync('dav1d', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const scratch = mkdtempSync(join(tmpdir(), 'avif-file-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** The first plane dav1d decodes from these OBUs. */
function lumaWithDav1d(obus: Uint8Array, width: number, height: number): Uint8Array {
  const input = join(scratch, 'in.obu');
  const output = join(scratch, 'out.yuv');
  writeFileSync(input, Buffer.concat([Buffer.from([0x12, 0]), obus]));
  execFileSync('dav1d', ['-q', '-i', input, '--demuxer', 'section5', '--muxer', 'yuv', '-o', output]);
  return readFileSync(output).subarray(0, width * height);
}

/** A picture with soft and hard edges in its alpha: a ramp, a disc, a fully transparent corner. */
function translucent(width: number, height: number, kind: 'scene' | 'screen' = 'scene'): TestImage {
  const image = makeImage(kind, width, height, 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const inside = (x - width / 2) ** 2 + (y - height / 2) ** 2 < (Math.min(width, height) / 3) ** 2;
      image.data[(y * width + x) * 4 + 3] = x < width / 8 && y < height / 8 ? 0 : inside ? 255 : Math.round((255 * x) / width);
    }
  return image;
}

/** The bands coded one by one, each on a module of its own as the workers would, and put together. */
function byBands(image: TestImage, quality: number, grey: boolean, modules: Av1Module[]): Uint8Array {
  const { width, height } = image;
  const starts = bandsOf(width, height);
  const tiles: Uint8Array[] = [];
  let head: Uint8Array | undefined;
  const { tools, mean } = pictureFor(image.data, width, height, { quality });
  for (let band = 0; band < starts.length - 1; band++) {
    const rows = image.data.subarray(starts[band]! * width * 4, starts[band + 1]! * width * 4);
    const out = encodeBand(modules[band % modules.length]!, { width, height, ...settings({ quality }, grey), band, grey, tools, mean }, rows);
    head ??= out.head;
    tiles.push(out.tiles);
  }
  return assemble(head!, tiles);
}

test('the bands put together are the bytes of the whole picture, and the layout is the one of encoder.c', async () => {
  const modules = await Promise.all([instantiate(), instantiate(), instantiate()]);
  for (const [width, height] of [
    [1, 1],
    [100, 60],
    [1500, 1600], // two bands
    [2049, 1153],
    [8000, 400], // two tiles in every band
  ] as const) {
    for (const kind of ['scene', 'screen'] as const) {
      const image = translucent(width, height, kind);
      for (const grey of [false, true]) {
        const whole = encodePicture(modules[0]!, image, { quality: 60 }, grey, pictureFor(image.data, width, height, { quality: 60 }));
        assert.deepEqual(byBands(image, 60, grey, modules), whole, `${kind} ${width}x${height}${grey ? ', alpha' : ''}`);
      }
    }
  }
  const av1 = modules[0]!;
  for (const [width, height] of [[1, 1], [64, 64], [2000, 1200], [4000, 3000], [4032, 3024], [6000, 4000], [8000, 6000], [16384, 16384], [300, 65536]]) {
    av1.reset();
    assert.ok(av1.begin(width!, height!, 100, 70, 0, 0, 0, -1), `${width}x${height}`);
    const starts = Array.from({ length: av1.bands() }, (_, i) => av1.bandStart(i));
    assert.deepEqual([...starts, height], bandsOf(width!, height!), `${width}x${height}`);
  }
  assert.equal(bandsOf(1920, 1080).length - 1, 1, 'two million pixels are one band');
  assert.equal(bandsOf(4000, 3000).length - 1, 8, 'twelve million are eight');
});

test('the alpha is a picture of grey levels that a decoder shows exactly as coded', { skip: !dav1d && 'dav1d is not installed' }, async () => {
  const av1 = await instantiate();
  for (const [width, height, quality, kind] of [[1, 1, 80, 'scene'], [37, 23, 50, 'scene'], [640, 427, 80, 'scene'], [5000, 70, 100, 'scene'], [640, 427, 60, 'screen'], [4160, 200, 90, 'screen']] as const) {
    const image = translucent(width, height, kind);
    // With the tools of the colours: for a screenshot palettes and copies.
    const obus = encodePicture(av1, image, { quality }, true, pictureFor(image.data, width, height, { quality }));
    const shown = lumaWithDav1d(obus, width, height);
    const stride = av1.planeStride(0);
    const recon = new Uint8Array(av1.memory.buffer, av1.plane(0), stride * height);
    let bad = 0;
    let error = 0;
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        bad += Number(shown[y * width + x] !== recon[y * stride + x]);
        error += Math.abs(recon[y * stride + x]! - image.data[(y * width + x) * 4 + 3]!);
      }
    assert.equal(bad, 0, `${width}x${height}`);
    assert.ok(error / width / height < 2, `${kind} ${width}x${height}: alpha off by ${(error / width / height).toFixed(2)} on average`);
  }
});

test('an opaque image has one picture; a translucent one its alpha as an auxiliary item', async () => {
  const opaqueFile = parseHeif(await encodeAvif(makeImage('scene', 120, 80), { quality: 70 }));
  assert.equal(opaqueFile.items.size, 1);
  const file = parseHeif(await encodeAvif(translucent(120, 80), { quality: 70 }));
  assert.equal(file.items.size, 2);
  const [alpha] = [...file.items.keys()].filter((id) => file.references(id, 'auxl').includes(file.primary));
  assert.ok(alpha);
  const kinds = file.properties(alpha).map((p) => p.type);
  assert.deepEqual(kinds, ['ispe', 'av1C', 'pixi', 'auxC']);
  const auxC = file.properties(alpha).find((p) => p.type === 'auxC')!;
  assert.equal(new TextDecoder().decode(auxC.data.subarray(4, -1)), 'urn:mpeg:mpegB:cicp:systems:auxiliary:alpha');
  assert.equal(file.properties(alpha).find((p) => p.type === 'av1C')!.data[2], 0b0001_1100, 'grey levels');
});

test('large pictures: no baseline profile brand above 8.9 million pixels, level 6.0 up to 35.6 million, none above', async () => {
  // Flat, one colour: chroma at half size keeps profile 0; at full size the brand is MA1A.
  const half = { quality: 50, chroma: '4:2:0' } as const;
  const brands = parseHeif(await encodeAvif(makeImage('flat', 3000, 2000), half)).brands;
  assert.ok(brands.includes('MA1B'), 'six million pixels: baseline profile');
  assert.ok(parseHeif(await encodeAvif(makeImage('flat', 3000, 2000), { quality: 50, chroma: '4:4:4' })).brands.includes('MA1A'), 'advanced profile up to level 6.0');
  const av1 = await instantiate();
  const levelFor = (width: number, height: number): number => {
    av1.reset();
    av1.begin(width, height, 100, 70, 0, 0, 0, -1);
    av1.head();
    return levelOf(new Uint8Array(av1.memory.buffer, av1.output(), 8));
  };
  assert.equal(levelFor(3000, 2000), 12, 'level 5.0');
  assert.equal(levelFor(4000, 3000), 16, 'level 6.0');
  assert.equal(levelFor(6000, 4000), 16, 'level 6.0');
  assert.equal(levelFor(8000, 6000), 31, 'above every level: seq_level_idx 31');
  const big = parseHeif(await encodeAvif(makeImage('flat', 4000, 3000), half));
  assert.deepEqual(big.brands, ['avif', 'avif', 'mif1', 'miaf']);
  assert.equal(big.items.size, 1, 'one picture, not a grid');
});

test('EXIF and XMP of a JPEG go into the AVIF as items: upright, without the place unless asked', async () => {
  const pixels = makeImage('scene', 64, 48);
  const jpeg = writeBlocks(encodeJpeg(pixels, { quality: 80 }), 'jpeg', { exif: sampleExif({ orientation: 6 }), xmp: sampleXmp({ orientation: 6 }) });
  const avif = await encodeAvif(pixels, { quality: 70 });
  for (const gps of [false, true]) {
    const { bytes, warnings } = await carryMetadata(jpeg, avif, { gps, width: 64, height: 48 });
    assert.deepEqual(warnings, []);
    const blocks = readHeifBlocks(bytes);
    assert.ok(blocks.exif && blocks.xmp);
    const values = readExif(blocks.exif);
    assert.equal(values.orientation, 1, 'the pixels are already turned');
    assert.equal(values.location !== undefined, gps);
    assert.equal(/Orientation="6"|<tiff:Orientation>6/.test(new TextDecoder().decode(blocks.xmp)), false, 'no turn left in XMP');
    // The pictures are copied as they are.
    const before = parseHeif(avif);
    const after = parseHeif(bytes);
    assert.deepEqual(after.data(after.primary), before.data(before.primary));
  }
  // An edit of a result that has no EXIF yet makes one.
  const edited = editAvif(avif, { author: 'Someone' });
  assert.equal(readExif(readHeifBlocks(edited).exif!).author, 'Someone');
  assert.equal(editAvif(avif, {}), avif, 'an empty edit changes nothing');
});

// ---------------------------------------------------------------- the workers

/** Runs the real band coder, as worker.ts does, a tick after each message. */
class FakeWorker {
  static instances: FakeWorker[] = [];
  static failing = 0; // how many of the next ones cannot start
  static crashing = false;
  static unloadable = 0; // how many of the next ones start but cannot load their script
  onmessage: ((event: { data: WorkerMessage }) => void) | null = null;
  onerror: ((event: { preventDefault?: () => void }) => void) | null = null;
  terminated = false;
  jobs = 0;
  av1 = instantiate();

  constructor() {
    if (FakeWorker.failing > 0) {
      FakeWorker.failing--;
      throw new Error('blocked by Content-Security-Policy');
    }
    FakeWorker.instances.push(this);
    const loads = FakeWorker.unloadable-- <= 0;
    setImmediate(() => (loads ? this.send({ type: 'ready' }) : this.onerror?.({})));
  }

  postMessage(request: EncodeRequest): void {
    this.jobs++;
    setImmediate(async () => {
      if (FakeWorker.crashing) {
        if (!this.terminated) this.onerror?.({});
        return;
      }
      const { buffer, ...job } = request;
      const { tiles, head } = encodeBand(await this.av1, job, new Uint8Array(buffer));
      this.send({ type: 'done', tiles: tiles.buffer as ArrayBuffer, head: head?.buffer as ArrayBuffer | undefined });
    });
  }

  terminate(): void {
    this.terminated = true;
  }

  send(message: WorkerMessage): void {
    if (!this.terminated) this.onmessage?.({ data: message });
  }
}

const scope = globalThis as { Worker?: unknown };
const original = scope.Worker;
function install(cores: number): void {
  FakeWorker.instances = [];
  FakeWorker.failing = 0;
  FakeWorker.crashing = false;
  FakeWorker.unloadable = 0;
  scope.Worker = FakeWorker;
  Object.defineProperty(globalThis, 'navigator', { value: { hardwareConcurrency: cores }, configurable: true });
}
const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
afterEach(() => {
  scope.Worker = original;
  Object.defineProperty(globalThis, 'navigator', navigatorBefore);
});

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ImageRecodeError, String(error));
    return error.code;
  }
  return 'resolved';
}

test('one, two or four workers give the same bytes as one module on this thread', async () => {
  for (const kind of ['scene', 'screen'] as const) {
    const image = translucent(1600, 1800, kind); // two bands, and two more for the alpha
    const here = await encodeAvif(image, { quality: 60 });
    for (const most of [1, 2, 4]) {
      install(8);
      const bytes = await encodeOffThread(new Uint8ClampedArray(image.data), 1600, 1800, 60, undefined, most);
      assert.deepEqual(bytes, here, `${kind}, ${most} workers`);
      assert.equal(FakeWorker.instances.length, most);
      assert.ok(FakeWorker.instances.every((worker) => worker.terminated && worker.jobs > 0));
    }
  }
  assert.equal(MOST_WORKERS, 4);
});

test('never more workers than cores or bands; a small picture takes one', async () => {
  install(2);
  await encodeOffThread(new Uint8ClampedArray(translucent(1600, 1800).data), 1600, 1800, 60);
  assert.equal(FakeWorker.instances.length, 2, 'two cores');
  install(16);
  await encodeOffThread(new Uint8ClampedArray(makeImage('scene', 900, 700).data), 900, 700, 60);
  assert.equal(FakeWorker.instances.length, 1, 'one band');
});

test('an abort stops every worker; a crash fails; no worker at all means this thread', async () => {
  install(8);
  const image = makeImage('scene', 1600, 1800);
  const controller = new AbortController();
  const pending = encodeOffThread(new Uint8ClampedArray(image.data), 1600, 1800, 60, controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  assert.equal(await codeOf(pending), 'aborted');
  assert.ok(FakeWorker.instances.length === 2 && FakeWorker.instances.every((worker) => worker.terminated));

  install(8);
  FakeWorker.crashing = true;
  assert.equal(await codeOf(encodeOffThread(new Uint8ClampedArray(image.data), 1600, 1800, 60)), 'encode-failed');
  assert.ok(FakeWorker.instances.every((worker) => worker.terminated));

  install(8);
  FakeWorker.failing = 10;
  const small = makeImage('scene', 90, 60);
  assert.deepEqual(await encodeOffThread(new Uint8ClampedArray(small.data), 90, 60, 60), await encodeAvif(small, { quality: 60 }));
  // One of two cannot load its script: the other does all the bands.
  install(8);
  FakeWorker.unloadable = 1;
  assert.deepEqual(await encodeOffThread(new Uint8ClampedArray(image.data), 1600, 1800, 60), await encodeAvif(image, { quality: 60 }));
  assert.deepEqual(FakeWorker.instances.map((worker) => worker.jobs), [0, 2]);
  // Neither can: this thread.
  install(8);
  FakeWorker.unloadable = 2;
  assert.deepEqual(await encodeOffThread(new Uint8ClampedArray(small.data), 90, 60, 60), await encodeAvif(small, { quality: 60 }));
});

test('without any worker, on this thread, `chroma` is kept: 4:4:4 is AV1 profile 1, 4:2:0 profile 0', async () => {
  /** [profile, subsampling bits] from the av1C box of the picture. */
  const colour = (bytes: Uint8Array): number[] => {
    const file = parseHeif(bytes);
    const av1C = file.properties(file.primary).find((p) => p.type === 'av1C')!.data;
    return [av1C[1]! >> 5, av1C[2]! & 0b1100];
  };
  // A photo gets 4:2:0 and a screenshot 4:4:4 when nothing is asked: each is asked for the other here.
  const photo = makeImage('scene', 90, 60);
  const screen = makeImage('screen', 640, 400);
  const cases = [
    [photo, 90, 60, '4:4:4', [1, 0]],
    [photo, 90, 60, '4:2:0', [0, 0b1100]],
    [screen, 640, 400, '4:2:0', [0, 0b1100]],
    [screen, 640, 400, '4:4:4', [1, 0]],
  ] as const;
  // No worker can be made; none loads its script; there is no Worker at all (as in Node).
  const ways: [string, () => void][] = [
    ['the constructor throws', () => (FakeWorker.failing = 10)],
    ['no script loads', () => (FakeWorker.unloadable = 10)],
    ['no Worker', () => (scope.Worker = undefined)],
  ];
  for (const [way, arrange] of ways) {
    for (const [image, width, height, chroma, expected] of cases) {
      install(8);
      arrange();
      const bytes = await encodeOffThread(new Uint8ClampedArray(image.data), width, height, 60, undefined, MOST_WORKERS, chroma);
      assert.deepEqual(colour(bytes), expected, `${way}: ${width}x${height} asked for ${chroma}`);
      assert.deepEqual(bytes, await encodeAvif(image, { quality: 60, chroma }), `${way}: the bytes of the encoder called with ${chroma}`);
      assert.ok(FakeWorker.instances.every((worker) => worker.jobs === 0), `${way}: no worker coded anything`);
    }
  }
  // With workers the same files: the fallback is not a different encoder.
  install(8);
  assert.deepEqual(colour(await encodeOffThread(new Uint8ClampedArray(photo.data), 90, 60, 60, undefined, MOST_WORKERS, '4:4:4')), [1, 0]);
});

test('Node runs the WebAssembly version, with SIMD', () => {
  assert.equal(supported(), true);
});

test('a Content-Security-Policy without wasm-unsafe-eval is named when neither version runs', async () => {
  install(8);
  FakeWorker.crashing = false;
  const { encodeOffThread } = await import('../../src/avif/client.ts');
  const original = FakeWorker.prototype.postMessage;
  FakeWorker.prototype.postMessage = function (this: FakeWorker) {
    setImmediate(() => this.send({ type: 'error', message: "WebAssembly.compile(): violates the following Content Security policy directive" }));
  };
  try {
    await assert.rejects(encodeOffThread(new Uint8ClampedArray(90 * 60 * 4).fill(255), 90, 60, 60), (error: unknown) => error instanceof ImageRecodeError && error.code === 'encode-failed' && error.message.includes("'wasm-unsafe-eval'"));
  } finally {
    FakeWorker.prototype.postMessage = original;
  }
});
