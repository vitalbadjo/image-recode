// SVG input: the parts that need no browser. The size of the picture and of
// its drawing are plain functions; how a file is told to be SVG and what
// happens off a page (Node is like a worker here: no <img>, no XML parser)
// run through convertImage itself. Drawing is checked on test/browser/svg.html.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ImageRecodeError, convertImage, convertImages } from '../../src/index.ts';
import { openOtherwise } from '../../src/heif/open.ts';
import { place } from '../../src/native.ts';
import { drawnSize, pixels, sizeOf } from '../../src/svg/size.ts';
import type { ResizeOptions } from '../../src/types.ts';

const near = (actual: number | undefined, expected: number): void => assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test('a length of the root element: a number is pixels, absolute units are converted', () => {
  assert.equal(pixels('24'), 24);
  assert.equal(pixels('24px'), 24);
  assert.equal(pixels(' 24PX '), 24);
  assert.equal(pixels('+10.5'), 10.5);
  assert.equal(pixels('.5'), 0.5);
  assert.equal(pixels('5.'), 5);
  assert.equal(pixels('1e2'), 100);
  assert.equal(pixels('1.5e+1px'), 15);
  assert.equal(pixels('1in'), 96);
  near(pixels('2.54cm'), 96);
  near(pixels('25.4mm'), 96);
  near(pixels('101.6Q'), 96);
  near(pixels('101.6q'), 96);
  assert.equal(pixels('72pt'), 96);
  assert.equal(pixels('6pc'), 96);
  near(pixels('210mm'), 793.7007874015749); // A4
});

test('what gives no size: nothing, a percentage, units of the font or the window, zero, a negative, text', () => {
  for (const value of [null, undefined, '', ' ', '100%', '2em', '3ex', '1rem', '10vw', '1ch', '0', '0px', '-5', '-5px', 'auto', 'px', '1 px', '1,5', '10 20', '1e', 'e2', '0x10', 'Infinity', 'NaN', '1e999', '12abc', 'constructor', '1constructor']) {
    assert.equal(pixels(value), undefined, String(value));
  }
});

test('the size of the picture: width and height, else the viewBox, else 300 by 150', () => {
  assert.deepEqual(sizeOf('40', '20', null), { width: 40, height: 20, box: false });
  assert.deepEqual(sizeOf('40', '20', '0 0 4 2'), { width: 40, height: 20, box: true });
  // Its own size wins over the viewBox, even with other proportions.
  assert.deepEqual(sizeOf('40', '20', '0 0 100 100'), { width: 40, height: 20, box: true });
  assert.deepEqual(sizeOf(null, null, '0 0 24 24'), { width: 24, height: 24, box: true });
  assert.deepEqual(sizeOf(null, null, '-10 -10 512.5 256'), { width: 512.5, height: 256, box: true });
  assert.deepEqual(sizeOf(null, null, null), { width: 300, height: 150, box: false });
  assert.deepEqual(sizeOf('100%', '100%', '0 0 30 20'), { width: 30, height: 20, box: true });
  assert.deepEqual(sizeOf('100%', '100%', null), { width: 300, height: 150, box: false });
  assert.deepEqual(sizeOf('1in', '0.5in', null), { width: 96, height: 48, box: false });
});

test('one side with a viewBox: the other follows the proportions; without one it is the default', () => {
  assert.deepEqual(sizeOf('48', null, '0 0 24 12'), { width: 48, height: 24, box: true });
  assert.deepEqual(sizeOf(null, '48', '0 0 24 12'), { width: 96, height: 48, box: true });
  assert.deepEqual(sizeOf('48', '100%', '0 0 24 12'), { width: 48, height: 24, box: true });
  assert.deepEqual(sizeOf('48', null, null), { width: 48, height: 150, box: false });
  assert.deepEqual(sizeOf(null, '48', null), { width: 300, height: 48, box: false });
});

test('a viewBox: spaces, commas or both; one that cannot be used counts as none', () => {
  for (const good of ['0 0 24 12', '0,0,24,12', '0, 0, 24, 12', ' 0 0\t24\n12 ', '0 ,0 , 24 ,12', '-5 -5 24 12', '0 0 2.4e1 12']) {
    assert.deepEqual(sizeOf(null, null, good), { width: 24, height: 12, box: true }, good);
  }
  for (const bad of ['', '0 0 24', '0 0 24 12 1', '0 0 0 12', '0 0 24 0', '0 0 -24 12', '0 0 a 12', '0 0 24 12px', '0,,0 24 12', 'none', '0 0 Infinity 12']) {
    assert.deepEqual(sizeOf(null, null, bad), { width: 300, height: 150, box: false }, bad);
    assert.deepEqual(sizeOf('10', '20', bad), { width: 10, height: 20, box: false }, bad);
  }
});

test('drawn at the size asked for: an SVG grows by itself, only upscale: false keeps its own size', () => {
  assert.deepEqual(drawnSize(24, 24, undefined), [24, 24]);
  assert.deepEqual(drawnSize(24, 24, { width: 1024 }), [1024, 1024]);
  assert.deepEqual(drawnSize(24, 24, { width: 1024, upscale: true }), [1024, 1024]);
  assert.deepEqual(drawnSize(24, 24, { width: 1024, upscale: false }), [24, 24]);
  assert.deepEqual(drawnSize(300, 150, { height: 600 }), [1200, 600]);
  assert.deepEqual(drawnSize(300, 150, { width: 1000, height: 1000 }), [1000, 500]);
  // Smaller is smaller for everyone.
  assert.deepEqual(drawnSize(300, 150, { width: 100 }), [100, 50]);
  assert.deepEqual(drawnSize(300, 150, { width: 100, upscale: false }), [100, 50]);
  // A size with a fraction is rounded, as a browser rounds it for an <img>.
  assert.deepEqual(drawnSize(10.5, 10.4, undefined), [11, 10]);
  assert.deepEqual(drawnSize(0.2, 0.2, undefined), [1, 1]);
  // 'cover' fills the size, the canvas code cuts off the rest; 'contain' fits inside it.
  assert.deepEqual(drawnSize(100, 50, { width: 400, height: 400, fit: 'cover' }), [800, 400]);
  assert.deepEqual(drawnSize(100, 50, { width: 400, height: 400, fit: 'contain' }), [400, 200]);
  assert.deepEqual(drawnSize(100, 50, { width: 400, height: 400, fit: 'cover', upscale: false }), [100, 50]);
  assert.deepEqual(drawnSize(100, 50, { width: 40, height: 40, fit: 'cover', upscale: false }), [80, 40]);
});

test('the canvas code finds nothing left to scale in a drawn SVG, and the result has the size asked for', () => {
  const fits = ['inside', 'cover', 'contain'] as const;
  let seed = 5;
  const rnd = (max: number): number => 1 + ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) % max);
  for (let i = 0; i < 30000; i++) {
    // Whole and broken sizes, tiny icons and long strips.
    const w = rnd(i % 3 ? 2000 : 12) / (i % 4 ? 1 : 7);
    const h = rnd(i % 5 ? 2000 : 12) / (i % 6 ? 1 : 3);
    const fit = fits[i % 3];
    const upscale = [undefined, true, false][(i >> 2) % 3];
    const resize: ResizeOptions = { fit, ...(upscale !== undefined && { upscale }) };
    if (fit !== 'inside' || i % 7 < 5) resize.width = rnd(i % 11 ? 4000 : 6);
    if (fit !== 'inside' || i % 7 > 2) resize.height = rnd(i % 2 ? 4000 : 6);
    const [dw, dh] = drawnSize(w, h, resize);
    const p = place(dw, dh, resize);
    const label = `${w}x${h} ${JSON.stringify(resize)} drawn ${dw}x${dh} -> ${JSON.stringify(p)}`;
    assert.ok(Number.isInteger(dw) && Number.isInteger(dh) && dw >= 1 && dh >= 1, label);
    // Pixel for pixel: what is taken is what is put.
    assert.equal(p.dw, p.sw, label);
    assert.equal(p.dh, p.sh, label);
    assert.ok(Number.isInteger(p.sx * 2) && Number.isInteger(p.sy * 2), label);
    if (upscale !== false) {
      assert.equal(p.limited, false, label);
      if (fit !== 'inside') assert.deepEqual([p.width, p.height], [resize.width, resize.height], label);
      // 'inside' reaches one of the sides given and stays within both.
      else {
        assert.ok(p.width === resize.width || p.height === resize.height, label);
        assert.ok(p.width <= (resize.width ?? Infinity) && p.height <= (resize.height ?? Infinity), label);
      }
    } else if (fit === 'inside') {
      assert.ok(dw <= Math.max(1, Math.round(w)) && dh <= Math.max(1, Math.round(h)), label);
    }
  }
});

test('maxBytes draws an SVG again at the smaller size it asks for, never above it', () => {
  // The search asks for `{ width, height }` without `upscale`.
  for (const [w, h, width, height] of [[24, 24, 700, 700], [300, 150, 1900, 950], [37, 91, 406, 1000], [512.5, 256, 973, 486]]) {
    const [dw, dh] = drawnSize(w, h, { width, height });
    const p = place(dw, dh, { width, height });
    assert.ok(p.width <= width && p.height <= height && (p.width === width || p.height === height), `${w}x${h} into ${width}x${height}: ${p.width}x${p.height}`);
  }
});

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>';

async function failure(source: Blob): Promise<ImageRecodeError> {
  try {
    await convertImage(source, { to: 'png' });
  } catch (error) {
    assert.ok(error instanceof ImageRecodeError, String(error));
    return error;
  }
  throw new Error('converted without a browser');
}

test('off a page (a worker, Node) an SVG ends in decode-failed that says where it can be converted', async () => {
  const typed = await failure(new Blob([SVG], { type: 'image/svg+xml' }));
  assert.equal(typed.code, 'decode-failed');
  assert.match(typed.message, /on a page only, not in a worker/);
  // As a server names it.
  assert.match((await failure(new Blob([SVG], { type: 'image/svg+xml;charset=utf-8' }))).message, /on a page only/);
  // A File from a file input.
  assert.match((await failure(new File([SVG], 'icon.svg', { type: 'image/svg+xml' }))).message, /on a page only/);
});

test('without a type an SVG is known by how the file starts', async () => {
  const starts = [
    SVG,
    `\n  ${SVG}`,
    `﻿${SVG}`,
    `<?xml version="1.0" encoding="UTF-8"?>\n${SVG}`,
    `<!-- made by hand -->\n${SVG}`,
    `<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n${SVG}`,
    SVG.replace('<svg', '<SVG'),
  ];
  for (const text of starts.slice(0, 6)) {
    for (const type of ['', 'text/plain', 'application/octet-stream', 'text/xml']) {
      assert.match((await failure(new Blob([text], { type }))).message, /on a page only/, `${type}: ${text.slice(0, 30)}`);
    }
  }
  // XML that is something else, text, and a picture cut short are still "not an image".
  for (const other of ['<?xml version="1.0"?><note>svg</note>', '<!DOCTYPE html><html><body></body></html>', '<html><svg></svg></html>', 'svg', '{"svg": "<svg>"}', starts[6]]) {
    const error = await failure(new Blob([other]));
    assert.equal(error.code, 'decode-failed');
    assert.match(error.message, /could not read this file as an image/, other);
  }
});

test('the way taken for a file the browser could not open keeps what the browser said, for a file that is no SVG', async () => {
  const refused = new Error('refused');
  await assert.rejects(openOtherwise(new Blob(['<?xml version="1.0"?><note/>']), refused, undefined, []), (error: ImageRecodeError) => error.code === 'decode-failed' && error.cause === refused);
});

test('in a batch an SVG that cannot be drawn is its own item; the others go on', async () => {
  const items = [];
  for await (const item of convertImages([new Blob([SVG], { type: 'image/svg+xml' }), new Blob(['x'])], { to: 'webp', resize: { width: 64 } })) items.push(item);
  assert.deepEqual(items.map((item) => item.error?.code), ['decode-failed', 'decode-failed']);
  assert.match(items[0].error!.message, /SVG/);
  assert.doesNotMatch(items[1].error!.message, /SVG/);
});
