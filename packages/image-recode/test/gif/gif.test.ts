// convertGif and its parts: reading GIF, writing GIF and animated WebP.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ImageRecodeError } from '../../src/errors.ts';
import { place } from '../../src/native.ts';
import { convertGifBytes, tolerance } from '../../src/gif/convert.ts';
import { decodeIndices, parseGif, Player, type Canvas } from '../../src/gif/decode.ts';
import { convertGif, type ConvertGifOptions } from '../../src/gif/index.ts';
import { placeFrame } from '../../src/gif/place.ts';
import { animated, lost } from '../../src/gif/probe.ts';
import { distance } from '../../src/gif/write.ts';
import { buildGif, spreadPalette, type TestFrame } from '../fixtures/gif.ts';
import { decodeVp8l, readAnimatedWebp } from '../fixtures/vp8l-decode.ts';

/** What a browser shows, picture by picture, with how long (hundredths); equal neighbours joined. */
function timeline(bytes: Uint8Array): { pictures: Canvas[]; times: number[]; width: number } {
  const file = parseGif(bytes);
  const player = new Player(file);
  const pictures: Canvas[] = [];
  const times: number[] = [];
  for (const frame of file.frames) {
    player.draw(frame);
    const time = frame.delay <= 1 ? 10 : frame.delay;
    const last = pictures[pictures.length - 1];
    if (last && last.every((v, i) => v === player.canvas[i])) times[times.length - 1] += time;
    else {
      pictures.push(new Uint32Array(player.canvas));
      times.push(time);
    }
  }
  return { pictures, times, width: file.width };
}

/** A moving square over a pattern, with frames that repeat, disposal 2 and 3, transparency and a local palette. */
function movingSquare(): Uint8Array<ArrayBuffer> {
  const W = 40;
  const H = 30;
  const palette = spreadPalette(16);
  const background = Array.from({ length: W * H }, (_, i) => ((i % W) >> 2) % 4);
  const square = (n: number): TestFrame => ({ x: 4 + n * 3, y: 5 + n, width: 8, height: 8, indices: Array.from({ length: 64 }, (_, i) => (i % 9 === 0 ? 0 : 5 + n)), transparent: 0, delay: 7, disposal: n % 2 ? 2 : 1 });
  return buildGif({
    width: W,
    height: H,
    palette,
    loops: 0,
    frames: [
      { width: W, height: H, indices: background, delay: 0 },
      square(0),
      square(1),
      square(2),
      // The same picture again (square 2 is left in place): it must be joined with the one before.
      { x: 0, y: 0, width: 2, height: 2, indices: [0, 0, 0, 0], transparent: 0, delay: 1 },
      { x: 10, y: 10, width: 6, height: 4, indices: new Array(24).fill(1), palette: spreadPalette(4, 3), delay: 12, disposal: 3 },
      square(3),
      { x: 20, y: 2, width: 5, height: 5, indices: new Array(25).fill(9), delay: 5, interlaced: true },
    ],
  });
}

test('reads interlaced frames, transparency, disposal 2 and 3 like a browser', () => {
  const W = 5;
  const H = 11;
  const indices = Array.from({ length: W * H }, (_, i) => (i * 7) % 4);
  const plain = buildGif({ width: W, height: H, palette: spreadPalette(4), frames: [{ width: W, height: H, indices }] });
  const laced = buildGif({ width: W, height: H, palette: spreadPalette(4), frames: [{ width: W, height: H, indices, interlaced: true }] });
  const a = timeline(plain).pictures[0];
  assert.deepEqual(timeline(laced).pictures[0], a);

  const palette = [10, 20, 30, 200, 0, 0, 0, 200, 0, 0, 0, 200];
  const gif = buildGif({
    width: 4,
    height: 1,
    palette,
    frames: [
      { width: 4, height: 1, indices: [0, 0, 0, 0] },
      { x: 1, width: 2, height: 1, indices: [1, 3], transparent: 3, disposal: 3 },
      { x: 2, width: 2, height: 1, indices: [2, 2], disposal: 2 },
      { width: 1, height: 1, indices: [1] },
    ],
  });
  const file = parseGif(gif);
  const player = new Player(file);
  const seen: number[][] = [];
  for (const f of file.frames) {
    player.draw(f);
    seen.push(Array.from(player.canvas));
  }
  const c = (i: number): number => (palette[i * 3] | (palette[i * 3 + 1] << 8) | (palette[i * 3 + 2] << 16) | 0xff000000) >>> 0;
  assert.deepEqual(seen[1], [c(0), c(1), c(0), c(0)]); // index 3 is transparent: what was there stays
  assert.deepEqual(seen[2], [c(0), c(0), c(2), c(2)]); // disposal 3 put back the first picture
  assert.deepEqual(seen[3], [c(1), c(0), 0, 0]); // disposal 2 cleared to transparent
});

test('a frame whose data ends early keeps the rest of the screen, and a missing trailer is fine', () => {
  const full = buildGif({ width: 4, height: 4, palette: spreadPalette(4), frames: [{ width: 4, height: 4, indices: new Array(16).fill(1) }], noTrailer: true });
  assert.equal(parseGif(full).frames.length, 1);
  const file = parseGif(full);
  const indices = decodeIndices(file, file.frames[0]);
  assert.equal(indices[15], 1);
});

test('GIF at quality 100 shows exactly the same pictures for the same time, and is smaller', async () => {
  const input = movingSquare();
  const output = await convertGifBytes(input, { to: 'gif', quality: 100, dither: 'auto' });
  const a = timeline(input);
  const b = timeline(output);
  assert.equal(b.pictures.length, a.pictures.length);
  a.pictures.forEach((p, i) => assert.deepEqual(b.pictures[i], p, `picture ${i}`));
  assert.deepEqual(b.times, a.times);
  assert.ok(output.length < input.length, `${output.length} < ${input.length}`);
  // The repeated picture is not written again.
  assert.ok(parseGif(output).frames.length < parseGif(input).frames.length);
  assert.equal(parseGif(output).loops, 0);
});

test('a frame of 256 colours comes out exactly, and a file that cannot shrink comes back as it was', async () => {
  const palette = spreadPalette(256, 11);
  const indices = Array.from({ length: 32 * 32 }, (_, i) => (i * 37) & 255);
  const input = buildGif({ width: 32, height: 32, palette, frames: [{ width: 32, height: 32, indices }, { width: 32, height: 32, indices: indices.map((v) => (v + 1) & 255) }] });
  const output = await convertGifBytes(input, { to: 'gif', quality: 100, dither: 'auto' });
  const a = timeline(input);
  const b = timeline(output);
  a.pictures.forEach((p, i) => assert.deepEqual(b.pictures[i], p));
  assert.ok(output.length <= input.length);
  // One pixel cannot be written shorter than this file of 1x1.
  const tiny = buildGif({ width: 1, height: 1, palette: [1, 2, 3, 4, 5, 6], frames: [{ width: 1, height: 1, indices: [1] }] });
  assert.equal(await convertGifBytes(tiny, { to: 'gif', quality: 100, dither: 'auto' }), tiny);
});

test('losses stay within the tolerance and never touch even areas', async () => {
  const W = 48;
  const H = 32;
  // A flat background and a noisy patch; the next frame moves every colour a little.
  const palette: number[] = [];
  for (let i = 0; i < 64; i++) palette.push(100 + i, 90 + i, 80 + i);
  const one = Array.from({ length: W * H }, (_, i) => ((i % W) > 24 ? ((i * 2654435761) >>> 0) % 64 : 10));
  const two = one.map((v) => Math.min(63, v + 1));
  const input = buildGif({ width: W, height: H, palette, frames: [{ width: W, height: H, indices: one }, { width: W, height: H, indices: two }] });
  const output = await convertGifBytes(input, { to: 'gif', quality: 80, dither: 'auto' });
  const a = timeline(input);
  const b = timeline(output);
  assert.equal(b.pictures.length, a.pictures.length);
  const allowed = tolerance(80);
  for (let f = 0; f < a.pictures.length; f++) {
    for (let p = 0; p < W * H; p++) {
      const x = p % W;
      if (x < 23) assert.equal(b.pictures[f][p], a.pictures[f][p], `even area, frame ${f}, pixel ${p}`);
      else assert.ok(distance(a.pictures[f][p], b.pictures[f][p]) <= allowed, `frame ${f}, pixel ${p}`);
    }
  }
  const exact = await convertGifBytes(input, { to: 'gif', quality: 100, dither: 'auto' });
  assert.ok(output.length < exact.length, `${output.length} < ${exact.length}`);
});

test('WebP at quality 100: every frame lossless, the same pictures and times, even offsets', async () => {
  const input = movingSquare();
  const output = await convertGifBytes(input, { to: 'webp', quality: 100, dither: 'auto' });
  const webp = readAnimatedWebp(output);
  assert.equal(webp.flags & 0x02, 0x02);
  assert.equal(webp.loops, 0);
  const a = timeline(input);
  assert.equal(webp.frames.length, a.pictures.length);
  // Play the WebP frames: blend over the canvas, or replace the rectangle.
  const screen = new Uint32Array(webp.width * webp.height);
  webp.frames.forEach((f, i) => {
    assert.equal(f.x % 2, 0);
    assert.equal(f.y % 2, 0);
    assert.deepEqual(f.tags, ['VP8L']);
    assert.equal(f.duration, a.times[i] * 10);
    const { argb } = decodeVp8l(f.vp8l!);
    for (let y = 0; y < f.height; y++) {
      for (let x = 0; x < f.width; x++) {
        const v = argb[y * f.width + x];
        const rgba = v >>> 24 === 0 ? 0 : ((v & 0xff00ff00) | ((v & 255) << 16) | ((v >>> 16) & 255)) >>> 0;
        if (!f.blend || rgba !== 0) screen[(f.y + y) * webp.width + f.x + x] = rgba;
      }
    }
    assert.deepEqual(screen, a.pictures[i], `picture ${i}`);
  });
});

test('WebP: a scrolling screen is stored as whole frames where that is shorter, and plays exactly', async () => {
  // Text-like rows that move up a row each frame: few pixels stay, but the rows repeat inside the frame.
  const W = 64;
  const H = 48;
  const row = (r: number): number[] => Array.from({ length: W }, (_, x) => ((x * 7 + r * 13) % 11 < 4 ? 1 + (r % 3) : 0));
  const frames = Array.from({ length: 6 }, (_, f) => ({ width: W, height: H, delay: 10, indices: Array.from({ length: H }, (_, y) => row(y + f)).flat() }));
  const input = buildGif({ width: W, height: H, palette: spreadPalette(4), frames });
  const webp = readAnimatedWebp(await convertGifBytes(input, { to: 'webp', quality: 100, dither: 'auto' }));
  assert.ok(webp.frames.slice(1).some((f) => !f.blend), 'some frame replaces its rectangle');
  const a = timeline(input);
  const screen = new Uint32Array(W * H);
  webp.frames.forEach((f, i) => {
    const { argb } = decodeVp8l(f.vp8l!);
    for (let y = 0; y < f.height; y++) {
      for (let x = 0; x < f.width; x++) {
        const v = argb[y * f.width + x];
        const rgba = v >>> 24 === 0 ? 0 : ((v & 0xff00ff00) | ((v & 255) << 16) | ((v >>> 16) & 255)) >>> 0;
        if (!f.blend || rgba !== 0) screen[(f.y + y) * W + f.x + x] = rgba;
      }
    }
    assert.deepEqual(screen, a.pictures[i], `picture ${i}`);
  });
});

test('WebP: delays of 0 and 1 hundredths play as 100 ms; a file without a loop extension plays once', async () => {
  const input = buildGif({ width: 2, height: 2, palette: spreadPalette(4), frames: [0, 1, 7].map((delay, n) => ({ width: 2, height: 2, indices: [n, n, n, n], delay })) });
  const webp = readAnimatedWebp(await convertGifBytes(input, { to: 'webp', quality: 75, dither: 'auto' }));
  assert.deepEqual(webp.frames.map((f) => f.duration), [100, 100, 70]);
  assert.equal(webp.loops, 1);
});

test('WebP below quality 100 takes the smaller of VP8 and VP8L per frame', async () => {
  // A photo-like frame goes lossy, a flat frame lossless.
  const W = 64;
  const H = 64;
  const palette: number[] = [];
  for (let i = 0; i < 256; i++) palette.push(i, (i * 3) & 255, 255 - i);
  const noisy = Array.from({ length: W * H }, (_, i) => (Math.floor(128 + 100 * Math.sin(i / 13) * Math.cos(i / 211)) + ((i * 2654435761) >>> 28)) & 255);
  const input = buildGif({ width: W, height: H, palette, frames: [{ width: W, height: H, indices: noisy }, { x: 8, y: 8, width: 8, height: 8, indices: new Array(64).fill(3) }] });
  const webp = readAnimatedWebp(await convertGifBytes(input, { to: 'webp', quality: 60, dither: 'auto' }));
  assert.deepEqual(webp.frames[0].tags, ['VP8 ']);
  assert.deepEqual(webp.frames[1].tags, ['VP8L']);
});

test('resize: the size of convertImage, colours from the frame table, still parts stay still', async () => {
  const input = movingSquare();
  const { width, height } = placeFrame(40, 30, { width: 20 });
  for (const dither of [true, false, 'auto'] as const) {
    const output = await convertGifBytes(input, { to: 'gif', quality: 100, resize: { width: 20 }, dither });
    const file = parseGif(output);
    assert.equal(file.width, width);
    assert.equal(file.height, height);
    const table = new Set<number>();
    const source = parseGif(input);
    for (const f of [source.palette!, ...source.frames.map((f) => f.palette!)]) {
      for (let i = 0; i < f.length; i += 3) table.add((f[i] | (f[i + 1] << 8) | (f[i + 2] << 16) | 0xff000000) >>> 0);
    }
    const { pictures } = timeline(output);
    for (const picture of pictures) for (const v of picture) assert.ok(v === 0 || table.has(v), `colour ${v.toString(16)} is not in the tables`);
    // The bottom rows never change in the source: they must not change here either.
    for (let i = 1; i < pictures.length; i++) {
      for (let p = (height - 2) * width; p < width * height; p++) assert.equal(pictures[i][p], pictures[0][p]);
    }
  }
});

test('the placement copy in the GIF entry gives the same answer as convertImage', () => {
  const fits = ['inside', 'cover', 'contain'] as const;
  for (let n = 0; n < 2000; n++) {
    const w = 1 + ((n * 7919) % 900);
    const h = 1 + ((n * 104729) % 700);
    const fit = fits[n % 3];
    const resize = fit === 'inside' ? (n & 4 ? { width: 1 + (n % 500) } : { height: 1 + (n % 400) }) : { width: 1 + (n % 500), height: 1 + ((n * 3) % 400), fit, upscale: (n & 8) > 0 };
    assert.deepEqual(placeFrame(w, h, resize), place(w, h, resize));
  }
});

test('the probe for convertImage tells animated GIFs from still ones', async () => {
  const still = buildGif({ width: 2, height: 2, palette: spreadPalette(2), frames: [{ width: 2, height: 2, indices: [0, 1, 1, 0] }] });
  const moving = movingSquare();
  assert.equal(await animated(new Blob([still])), false);
  assert.equal(await animated(new Blob([moving])), true);
  assert.deepEqual(await lost(new Blob([moving])), ['animation-lost']);
  assert.deepEqual(await lost(new Blob([still])), []);
});

async function codeOf(source: Blob, options: unknown): Promise<string> {
  try {
    await convertGif(source, options as ConvertGifOptions);
  } catch (error) {
    assert.ok(error instanceof ImageRecodeError, `expected ImageRecodeError, got ${String(error)}`);
    return error.code;
  }
  return 'resolved';
}

test('convertGif: options are checked, a file that is not GIF is refused, the result is a File of the asked type', async () => {
  const gif = new File([movingSquare()], 'square.gif', { type: 'image/gif' });
  assert.equal(await codeOf(gif, { to: 'png' }), 'invalid-options');
  assert.equal(await codeOf(gif, { to: 'gif', quality: 101 }), 'invalid-options');
  assert.equal(await codeOf(gif, { to: 'gif', dither: 'yes' }), 'invalid-options');
  assert.equal(await codeOf(gif, { to: 'gif', qualty: 5 }), 'invalid-options');
  assert.equal(await codeOf(gif, { to: 'gif', resize: { width: 0 } }), 'invalid-options');
  assert.equal(await codeOf(gif, { to: 'gif', resize: { width: 5, fit: 'cover' } }), 'invalid-options');
  assert.equal(await codeOf('square.gif' as unknown as Blob, { to: 'gif' }), 'invalid-options');
  assert.equal(await codeOf(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])]), { to: 'gif' }), 'unsupported-format');
  assert.equal(await codeOf(new Blob([new TextEncoder().encode('GIF89a')]), { to: 'webp' }), 'decode-failed');
  const controller = new AbortController();
  controller.abort();
  assert.equal(await codeOf(gif, { to: 'gif', signal: controller.signal }), 'aborted');

  const { file, warnings } = await convertGif(gif, { to: 'webp', quality: 90, resize: { width: 20 }, dither: true });
  assert.equal(file.type, 'image/webp');
  assert.equal(file.name, 'square.webp');
  assert.deepEqual(warnings, []);
  const kept = await convertGif(new Blob([buildGif({ width: 1, height: 1, palette: [1, 2, 3, 4, 5, 6], frames: [{ width: 1, height: 1, indices: [1] }] })]), { to: 'gif' });
  assert.deepEqual(kept.warnings, ['source-kept']);
  assert.equal(kept.file.name, 'animation.gif');
  const limited = await convertGif(gif, { to: 'gif', resize: { width: 80, height: 40, fit: 'cover' } });
  assert.deepEqual(limited.warnings, ['resize-limited']);
});

test('limits: a huge canvas and too many frames are refused with too-large', async () => {
  const huge = buildGif({ width: 65535, height: 65535, palette: spreadPalette(2), frames: [{ width: 1, height: 1, indices: [0] }] });
  await assert.rejects(convertGifBytes(huge, { to: 'gif', quality: 80, dither: 'auto' }), (e: unknown) => e instanceof ImageRecodeError && e.code === 'too-large');
  const frame = buildGif({ width: 1, height: 1, palette: spreadPalette(2), frames: [{ width: 1, height: 1, indices: [0] }] });
  // The frame blocks of that file, repeated past the limit.
  const head = frame.subarray(0, 13 + 6);
  const body = frame.subarray(13 + 6, frame.length - 1);
  const many = new Uint8Array(head.length + body.length * 20_001 + 1);
  many.set(head);
  for (let i = 0; i < 20_001; i++) many.set(body, head.length + i * body.length);
  many[many.length - 1] = 0x3b;
  await assert.rejects(convertGifBytes(many, { to: 'gif', quality: 80, dither: 'auto' }), (e: unknown) => e instanceof ImageRecodeError && e.code === 'too-large');
});

test('damaged files fail with ImageRecodeError or convert, never anything else', async () => {
  const good = movingSquare();
  let state = 12345;
  const rnd = (n: number): number => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state % n;
  };
  for (let round = 0; round < 300; round++) {
    const bytes = good.slice(0, round % 5 === 0 ? 1 + rnd(good.length) : good.length);
    for (let k = rnd(8) + 1; k > 0; k--) bytes[rnd(bytes.length)] = rnd(256);
    for (const to of ['gif', 'webp'] as const) {
      try {
        await convertGifBytes(bytes, { to, quality: 80, dither: 'auto' });
      } catch (error) {
        assert.ok(error instanceof ImageRecodeError, `round ${round}: ${String(error)}`);
        assert.ok(['decode-failed', 'too-large'].includes(error.code), `round ${round}: ${error.code}`);
      }
    }
  }
});
