// The JavaScript version of the AVIF encoder (plain.ts, the same C without
// SIMD, translated at build time): the same bytes as WebAssembly, in whole pictures
// and in bands, and taken by itself where WebAssembly cannot run.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assemble, bandsOf, encodeAvif, encodeBand, instantiate, pictureFor, settings } from '../../src/avif/encode.ts';
import { packAvif } from '../../src/avif/container.ts';
import { makeImage, type TestImage } from '../fixtures/synthetic.ts';

function translucent(width: number, height: number): TestImage {
  const image = makeImage('scene', width, height, 5);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) image.data[(y * width + x) * 4 + 3] = x < width / 4 ? 0 : Math.round((255 * x) / width);
  return image;
}

test('the same bytes as WebAssembly: one pixel, odd sizes, noise at both ends of the scale, transparency', async () => {
  const cases: [TestImage, number][] = [
    [makeImage('scene', 1, 1), 80],
    [makeImage('scene', 13, 7), 50],
    [makeImage('noise', 33, 31), 1],
    [makeImage('noise', 97, 65), 100],
    [makeImage('noise', 97, 65), 0],
    [translucent(321, 203), 80],
    [makeImage('scene', 2049, 40), 60],
    [makeImage('screen', 640, 400), 80], // palettes, copies, identity, colour at full size
    [makeImage('screen', 4160, 120), 30],
  ];
  for (const [image, quality] of cases) {
    const wasm = await encodeAvif(image, { quality }, await instantiate('wasm'));
    const js = await encodeAvif(image, { quality }, await instantiate('js'));
    assert.deepEqual(js, wasm, `${image.width}x${image.height} at ${quality}`);
  }
});

test('bands coded by the JavaScript version fit those of WebAssembly, in any order', async () => {
  const image = translucent(1600, 1800); // two bands, and two for the alpha
  const whole = await encodeAvif(image, { quality: 60 }, await instantiate('wasm'));
  const starts = bandsOf(1600, 1800);
  const modules = [await instantiate('js'), await instantiate('wasm')];
  const picture = pictureFor(image.data, 1600, 1800, { quality: 60 });
  const pictures = [false, true].map((grey) => {
    const tiles: Uint8Array[] = [];
    let head: Uint8Array | undefined;
    for (let band = starts.length - 2; band >= 0; band--) {
      const rows = image.data.subarray(starts[band]! * 1600 * 4, starts[band + 1]! * 1600 * 4);
      // Each band by the other kind of module than its neighbour.
      const out = encodeBand(modules[band % 2]!, { width: 1600, height: 1800, ...settings({ quality: 60 }, grey), band, grey, ...picture }, rows);
      tiles[band] = out.tiles;
      head ??= out.head;
    }
    return { obus: assemble(head!, tiles) };
  });
  assert.deepEqual(packAvif({ width: 1600, height: 1800, color: pictures[0]!, alpha: pictures[1]! }), whole);
});

test('where WebAssembly cannot run, the JavaScript version does, with the same bytes', async () => {
  const image = translucent(90, 60);
  const wasm = await encodeAvif(image, { quality: 70 }, await instantiate('wasm'));
  const scope = globalThis as { WebAssembly?: typeof WebAssembly };
  const original = scope.WebAssembly;
  try {
    // A page whose Content-Security-Policy forbids WebAssembly.
    scope.WebAssembly = {
      ...original!,
      instantiate: () => Promise.reject(new Error("WebAssembly.instantiate(): violates the Content Security policy directive script-src 'self'")),
    } as unknown as typeof WebAssembly;
    assert.deepEqual(await encodeAvif(image, { quality: 70 }), wasm, 'forbidden');
    await assert.rejects(instantiate('wasm'), /Content Security/);
    // No WebAssembly at all (a browser set to run none).
    delete scope.WebAssembly;
    assert.deepEqual(await encodeAvif(image, { quality: 70 }), wasm, 'missing');
  } finally {
    scope.WebAssembly = original;
  }
});

test('the JavaScript version has no eval and no new Function, so a strict Content-Security-Policy allows it', () => {
  const code = readFileSync(new URL('../../src/avif/plain.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(code, /\beval\b|new Function|\bFunction\(|WebAssembly\./);
});

test('the JavaScript version holds only the translation of our C and our own code: no code of Binaryen', async () => {
  // @ts-expect-error: a plain JavaScript module of the build, without types
  const { binaryenTraces } = (await import('../../scripts/own-code.mjs')) as { binaryenTraces: (text: string) => string[] };
  const code = readFileSync(new URL('../../src/avif/plain.ts', import.meta.url), 'utf8');
  assert.deepEqual(binaryenTraces(code), []);
  // The check finds what wasm2js writes around a translation.
  const theirs = 'function asmFunc(imports) {\n var bufferView;\n var HEAP8 = new Int8Array(buffer);\n var Math_imul = Math.imul;\n function __wasm_memory_grow(pagesToAdd) {}\n}';
  assert.equal(binaryenTraces(theirs).length, 5);
});
