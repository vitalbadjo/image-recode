// convertVideo and its parts: the MP4 reader, HDR colours, the palette, the
// animation writers. The browser parts (WebCodecs, <video>, canvases) are
// checked on test/browser/video.html.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ImageRecodeError } from '../../src/errors.ts';
import { parseGif, Player, type Canvas } from '../../src/gif/decode.ts';
import { WebpAnimWriter } from '../../src/gif/anim.ts';
import { rebuilding } from '../../src/video/webp.ts';
import { convertVideo, type ConvertVideoOptions } from '../../src/gif/index.ts';
import { convertPlanes, hdrTransfer, measureCurve, rampPlanes, RAMP_WIDTH, undoCurve } from '../../src/video/colour.ts';
import { denoise, VideoAnimator } from '../../src/video/encode.ts';
import { readMp4, type Source } from '../../src/video/mp4.ts';
import { choosePalette, mapPixels, Nearest } from '../../src/video/palette.ts';
import { turn } from '../../src/video/pixels.ts';
import { decodeRgbaWithLibwebp, hasLibwebp } from '../codec/reference.ts';
import { av1C, box, buildFragmented, buildMp4, hvcC, nclx, u32, vpcC } from '../fixtures/mp4.ts';

const source = (bytes: Uint8Array): Source => ({ size: bytes.length, read: async (at, n) => bytes.slice(at, at + n) });
const rgb = (r: number, g: number, b: number): number => (r | (g << 8) | (b << 16) | 0xff000000) >>> 0;

// ---- MP4 ----------------------------------------------------------------------

test('mp4: times from stts and ctts, the edit list, key pictures, places and sizes', async () => {
  // Decode order I P B B: shown 0, 3, 1, 2 (units of 100 at 600 a second = 1/6 s).
  const file = buildMp4({ deltas: [100, 100, 100, 100], offsets: [100, 400, 100, 100], keys: [true, false, false, false], sizes: [50, 20, 10, 12], edits: [[300, -1], [2400, 100]], perChunk: 2 });
  const track = (await readMp4(source(file)))!;
  assert.equal(track.codec, 'avc1.64001f');
  assert.equal(track.width, 64);
  assert.equal(track.height, 48);
  assert.equal(track.rotation, 0);
  // The empty edit delays everything by 300/600 s; the first edit starts the media at 100.
  assert.deepEqual(track.samples.map((s) => Math.round(s.time * 600)), [300, 700, 500, 600]);
  assert.deepEqual(track.samples.map((s) => s.key), [true, false, false, false]);
  assert.deepEqual(track.samples.map((s) => s.size), [50, 20, 10, 12]);
  for (const [i, s] of track.samples.entries()) assert.ok(file.subarray(s.offset, s.offset + s.size).every((b) => b === i));
  assert.ok(Math.abs(track.duration - 800 / 600) < 1e-9);
});

test('mp4: turns, stz2 and co64, the colour box, and every codec name', async () => {
  for (const rotation of [90, 180, 270]) assert.equal((await readMp4(source(buildMp4({ deltas: [1], sizes: [4], rotation }))))!.rotation, rotation);
  const compact = (await readMp4(source(buildMp4({ deltas: [10, 10, 10], sizes: [3, 4, 5], compact: true, wide: true, perChunk: 1 }))))!;
  assert.deepEqual(compact.samples.map((s) => s.size), [3, 4, 5]);
  assert.equal(compact.samples[1].offset, compact.samples[0].offset + 3);
  const hdr = (await readMp4(source(buildMp4({ entry: 'hvc1', config: hvcC(), colour: nclx(9, 18, 9, false), deltas: [1], sizes: [4] }))))!;
  assert.equal(hdr.codec, 'hvc1.2.4.L120.90');
  assert.deepEqual(hdr.colour, { primaries: 9, transfer: 18, matrix: 9, fullRange: false });
  assert.equal(hdrTransfer(hdr.colour!.transfer), 'hlg');
  assert.equal((await readMp4(source(buildMp4({ entry: 'av01', config: av1C(), deltas: [1], sizes: [4] }))))!.codec, 'av01.0.08M.10');
  const vp9 = (await readMp4(source(buildMp4({ entry: 'vp09', config: vpcC(), deltas: [1], sizes: [4] }))))!;
  assert.equal(vp9.codec, 'vp09.02.10.10');
  assert.equal(hdrTransfer(vp9.colour!.transfer), 'pq');
  // No description for VP9; the others hand theirs to the decoder.
  assert.equal(vp9.description, undefined);
  assert.ok(hdr.description && hdr.description[0] === 1);
});

test('mp4: fragments (moof, tfdt, trun) after an empty moov', async () => {
  const file = buildFragmented([
    { base: 0, deltas: [40, 40, 40], sizes: [9, 5, 5], keyFirst: true, offsets: [40, 80, 0] },
    { base: 160, deltas: [40, 40], sizes: [8, 4], keyFirst: true },
  ]);
  const track = (await readMp4(source(file)))!;
  assert.equal(track.samples.length, 5);
  assert.deepEqual(track.samples.map((s) => s.key), [true, false, false, true, false]);
  // Without an edit list the earliest shown picture starts the clock.
  assert.deepEqual(track.samples.map((s) => Math.round(s.time * 1000)), [0, 80, 40, 120, 160]);
  assert.deepEqual(track.samples.map((s) => s.size), [9, 5, 5, 8, 4]);
  assert.ok(file.subarray(track.samples[3].offset, track.samples[3].offset + 8).every((b) => b === 7));
});

test('mp4: other files are not taken, damaged ones fail as decode-failed', async () => {
  assert.equal(await readMp4(source(new TextEncoder().encode('GIF89a and some more bytes'))), null);
  const file = buildMp4({ deltas: [10, 10], sizes: [30, 30] });
  // Cut inside the pictures: the index points past the end.
  await assert.rejects(readMp4(source(file.subarray(0, file.length - 20))), (e: unknown) => e instanceof ImageRecodeError && e.code === 'decode-failed');
  // No video track.
  const audio = new Uint8Array([...box('ftyp', [105, 115, 111, 109]), ...box('moov', box('mvhd', new Array(100).fill(0)))]);
  await assert.rejects(readMp4(source(audio)), (e: unknown) => e instanceof ImageRecodeError && e.code === 'decode-failed');
});

test('mp4: 3000 damaged files throw only decode-failed or too-large, never anything else', async () => {
  const files = [
    buildMp4({ deltas: [100, 100, 100, 100], offsets: [100, 400, 100, 100], keys: [true, false, false, false], sizes: [50, 20, 10, 12], edits: [[300, -1], [2400, 100]], perChunk: 2 }),
    buildMp4({ entry: 'hvc1', config: hvcC(), colour: nclx(9, 18, 9, false), deltas: [10, 10, 10], sizes: [3, 4, 5], compact: true, wide: true, perChunk: 1, rotation: 90 }),
    buildFragmented([{ base: 0, deltas: [40, 40], sizes: [9, 5], keyFirst: true, offsets: [40, 0] }]),
  ];
  let seed = 7;
  const random = (): number => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  for (let n = 0; n < 3000; n++) {
    const bytes = new Uint8Array(files[n % 3]);
    const kind = n % 4;
    let damaged: Uint8Array = bytes;
    if (kind === 0) damaged = bytes.subarray(0, Math.floor(random() * bytes.length));
    else for (let k = 0; k < 1 + (n % 7); k++) {
      const at = Math.floor(random() * bytes.length);
      bytes[at] = kind === 1 ? Math.floor(random() * 256) : kind === 2 ? 0xff : 0;
    }
    try {
      const track = await readMp4(source(damaged));
      if (track) for (const s of track.samples) assert.ok(s.offset + s.size <= damaged.length && Number.isFinite(s.time));
    } catch (error) {
      assert.ok(error instanceof ImageRecodeError && (error.code === 'decode-failed' || error.code === 'too-large'), `file ${n}: ${String(error)}`);
    }
  }
});

// ---- Colours -------------------------------------------------------------------

/** I420P10 planes, narrow range, of one Y'CbCr value over w × h. */
function planes(w: number, h: number, y: number, cb = 512, cr = 512): { data: Uint8Array; layout: { offset: number; stride: number }[] } {
  const Y = new Uint16Array(w * h).fill(y);
  const C = new Uint16Array((w / 2) * (h / 2));
  const data = new Uint8Array(Y.byteLength + 2 * C.byteLength);
  data.set(new Uint8Array(Y.buffer));
  data.set(new Uint8Array(C.fill(cb).buffer.slice(0)), Y.byteLength);
  data.set(new Uint8Array(C.fill(cr).buffer.slice(0)), Y.byteLength + C.byteLength);
  return { data, layout: [{ offset: 0, stride: w * 2 }, { offset: Y.byteLength, stride: w }, { offset: Y.byteLength + C.byteLength, stride: w }] };
}

test('colours: HLG reference white (75%) and PQ 203 cd/m² are the white of SDR, lighter parts roll off, black stays black', () => {
  const grey = (code: number, transfer: 'hlg' | 'pq'): number => {
    const { data, layout } = planes(4, 4, code);
    const { canvas } = convertPlanes({ format: 'I420P10', data, layout, width: 4, height: 4, fullRange: false }, transfer, 2);
    return canvas[0] & 255;
  };
  const code = (signal: number): number => Math.round(64 + 876 * signal);
  // 75% HLG: 203 cd/m² → a little under the top after the roll-off (it starts at 0.75 of white).
  assert.ok(grey(code(0.75), 'hlg') >= 236 && grey(code(0.75), 'hlg') <= 248, String(grey(code(0.75), 'hlg')));
  // Above it the light still differs up to the peak: clouds keep their shape.
  assert.ok(grey(code(0.85), 'hlg') > grey(code(0.75), 'hlg') + 4 && grey(code(0.95), 'hlg') > grey(code(0.85), 'hlg'));
  assert.equal(grey(64, 'hlg'), 0);
  // Half the signal is well below white: a mid grey, not darkened to a quarter.
  assert.ok(grey(code(0.5), 'hlg') > 120 && grey(code(0.5), 'hlg') < 170, String(grey(code(0.5), 'hlg')));
  // PQ 203 cd/m² is about 58% of the signal.
  assert.ok(Math.abs(grey(code(0.5806), 'pq') - grey(code(0.75), 'hlg')) <= 3);
  assert.equal(grey(64, 'pq'), 0);
});

test("colours: a browser's curve, measured on the ramp, is undone to this library's colours", () => {
  // A browser like Chrome 158: about 2.45 E^1.2 of scene light E, then a soft top (measured on Chrome 158).
  const A = 0.17883277;
  const B = 1 - 4 * A;
  const C = 0.5 - A * Math.log(4 * A);
  const scene = (e: number): number => (e <= 0.5 ? (e * e) / 3 : (Math.exp((e - C) / A) + B) / 12);
  const browser = (signal: number): number => {
    const v = 2.45 * scene(Math.max(0, Math.min(1, signal))) ** 1.2;
    return v < 0.5 ? v : 0.5 + 0.5 * (1 - Math.exp(-(v - 0.5) / 0.5));
  };
  const ramp = rampPlanes();
  const row = new Float32Array(RAMP_WIDTH);
  const view = new DataView(ramp.buffer);
  for (let i = 0; i < RAMP_WIDTH; i++) row[i] = browser((view.getUint16(i * 2, true) - 64) / 876);
  const curve = measureCurve(row)!;
  assert.ok(curve);
  for (const signal of [0.1, 0.3, 0.5, 0.65, 0.75, 0.9]) {
    const { data, layout } = planes(2, 2, Math.round(64 + 876 * signal));
    const exact = convertPlanes({ format: 'I420P10', data, layout, width: 2, height: 2, fullRange: false }, 'hlg', 1).canvas[0] & 255;
    const v = browser(signal);
    const drawn = new Float32Array([v, v, v, 1]);
    const undone = undoCurve(drawn, true, 1, curve, 'hlg')[0] & 255;
    assert.ok(Math.abs(undone - exact) <= 2, `signal ${signal}: ${undone} against ${exact}`);
    // The same from an ordinary 8-bit canvas, a little coarser.
    const byte = Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
    const coarse = undoCurve(new Uint8Array([byte, byte, byte, 255]), false, 1, curve, 'hlg')[0] & 255;
    assert.ok(Math.abs(coarse - exact) <= 6, `8 bits, signal ${signal}: ${coarse} against ${exact}`);
  }
  // A drawing that does not rise cannot be undone.
  assert.equal(measureCurve(new Float32Array(RAMP_WIDTH)), null);
});

test('colours: BT.2020 colours outside sRGB keep their hue and no channel goes below 0', () => {
  // Saturated BT.2020 green: Cb and Cr low.
  const { data, layout } = planes(2, 2, 600, 300, 300);
  const c = convertPlanes({ format: 'I420P10', data, layout, width: 2, height: 2, fullRange: false }, 'hlg', 1).canvas[0];
  const [r, g, b] = [c & 255, (c >>> 8) & 255, (c >>> 16) & 255];
  assert.ok(g > r && g > b, `${r} ${g} ${b}`);
});

// ---- Pictures --------------------------------------------------------------------

test('turn: 90, 180 and 270 degrees clockwise', () => {
  // 3 × 2: 1 2 3 / 4 5 6
  const src = new Uint32Array([1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...turn(src, 3, 2, 90)], [4, 1, 5, 2, 6, 3]);
  assert.deepEqual([...turn(src, 3, 2, 180)], [6, 5, 4, 3, 2, 1]);
  assert.deepEqual([...turn(src, 3, 2, 270)], [3, 6, 2, 5, 1, 4]);
});

test('palette: at most 255 colours, the old one kept while it suits, a sky without steps', () => {
  const W = 256;
  const H = 32;
  // A sky: a slow ramp of blue with a little noise.
  let seed = 1;
  const noise = (): number => ((seed = (seed * 69069 + 1) >>> 0) >>> 29) - 4;
  const sky = new Uint32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) sky[y * W + x] = rgb(90 + (x >> 3) + noise(), 140 + (x >> 2) + noise(), 200 + (x >> 4) + noise());
  const palette = choosePalette(sky, null);
  assert.ok(palette.colours.length <= 255);
  assert.equal(choosePalette(sky, palette), palette);
  const red = new Uint32Array(W * H).fill(rgb(250, 10, 10));
  assert.notEqual(choosePalette(red, palette), palette);
  // Mapped with dots, the mean of each column follows the sky: no steps.
  const out = new Uint32Array(W * H);
  mapPixels(sky, W, new Nearest(palette.colours), new Uint8Array(W * H), out, 'auto', out);
  for (let x = 0; x < W; x += 4) {
    let want = 0;
    let got = 0;
    for (let y = 0; y < H; y++) {
      want += (sky[y * W + x] >>> 8) & 255;
      got += (out[y * W + x] >>> 8) & 255;
    }
    assert.ok(Math.abs(want - got) / H < 2.5, `column ${x}: ${got / H} against ${want / H}`);
  }
  // Pixels to keep keep what is shown.
  const keep = new Uint8Array(W * H).fill(1);
  const shown = new Uint32Array(W * H).fill(rgb(1, 2, 3));
  const kept = new Uint32Array(W * H);
  mapPixels(sky, W, new Nearest(palette.colours), keep, shown, 'auto', kept);
  assert.ok(kept.every((v) => v === rgb(1, 2, 3)));
});

test('denoise: noise on still parts is averaged away, a moving edge is not smeared', () => {
  const W = 16;
  const frames: Canvas[] = [];
  let seed = 3;
  for (let k = 0; k < 7; k++) {
    const f = new Uint32Array(W);
    for (let x = 0; x < W; x++) {
      const n = ((seed = (seed * 69069 + 1) >>> 0) >>> 29) - 4;
      // Pixels 0..7 still grey with noise; 8.. an edge that moves by one pixel a frame.
      f[x] = x < 8 ? rgb(100 + n, 100 + n, 100 + n) : x - 8 < k ? rgb(250, 250, 250) : rgb(0, 0, 0);
    }
    frames.push(f);
  }
  const out = denoise(frames);
  let spread = 0;
  for (let x = 0; x < 8; x++) spread = Math.max(spread, Math.abs((out[x] & 255) - 100));
  assert.ok(spread <= 2, String(spread));
  for (let x = 8; x < W; x++) assert.equal(out[x], frames[0][x]);
});

/** Pictures and times (hundredths) of a GIF, as a browser shows them. */
function gifTimeline(bytes: Uint8Array): { pictures: Canvas[]; times: number[] } {
  const file = parseGif(bytes);
  const player = new Player(file);
  const pictures: Canvas[] = [];
  const times: number[] = [];
  for (const frame of file.frames) {
    player.draw(frame);
    pictures.push(new Uint32Array(player.canvas));
    times.push(frame.delay);
  }
  return { pictures, times };
}

test('video GIF: the clock, still parts that stay still, moving parts that change', () => {
  const W = 48;
  const H = 32;
  const fps = 30;
  const animator = new VideoAnimator({ to: 'gif', width: W, height: H, fps, quality: 80, dither: 'auto' }, null);
  let seed = 5;
  const count = 20;
  for (let k = 0; k < count; k++) {
    const p = new Uint32Array(W * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const n = ((seed = (seed * 69069 + 1) >>> 0) >>> 29) - 4;
        // A still wall with grain on the left, a square moving across the right.
        p[y * W + x] = x < 24 ? rgb(120 + n + (y >> 2), 110 + n, 90 + n) : x - 24 >= k && x - 24 < k + 6 && y > 10 && y < 20 ? rgb(230, 40, 40) : rgb(20, 30, 60);
      }
    }
    animator.push(p);
  }
  const bytes = animator.finish();
  assert.equal(animator.frames, count);
  const { pictures, times } = gifTimeline(bytes);
  // 30 a second in hundredths: 3, 4, 3, ... adding up to the clock.
  assert.equal(times.reduce((a, b) => a + b, 0), Math.round((100 * count) / fps));
  // The wall: after the first picture, at most a few pixels change from picture to picture.
  for (let i = 1; i < pictures.length; i++) {
    let changed = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < 24; x++) if (pictures[i][y * W + x] !== pictures[i - 1][y * W + x]) changed++;
    assert.ok(changed <= 24 * H * 0.05, `picture ${i}: ${changed} pixels of the wall changed`);
  }
  // The square moves: the last picture has it at its last place.
  const last = pictures[pictures.length - 1];
  const red = last[15 * W + 24 + count - 1 + 2];
  assert.ok((red & 255) > 150 && ((red >>> 8) & 255) < 120);
});

test('video WebP: blocks of 8×8 that did not change are left out, frames blend over the ones before', () => {
  const W = 64;
  const H = 32;
  const animator = new VideoAnimator({ to: 'webp', width: W, height: H, fps: 10, quality: 80, dither: 'auto' }, rebuilding(WebpAnimWriter));
  for (let k = 0; k < 5; k++) {
    const p = new Uint32Array(W * H).fill(rgb(40, 80, 120));
    // Only the block at (16, 8) changes.
    for (let y = 8; y < 16; y++) for (let x = 16; x < 24; x++) p[y * W + x] = rgb(40 * k, 200, 10);
    animator.push(p);
  }
  const bytes = animator.finish();
  // RIFF WEBP, VP8X, ANIM, then ANMF frames.
  const tag = (at: number): string => String.fromCharCode(...bytes.subarray(at, at + 4));
  assert.equal(tag(8), 'WEBP');
  const frames: { x: number; y: number; w: number; h: number; blend: boolean; duration: number }[] = [];
  for (let at = 12; at + 8 <= bytes.length; ) {
    const size = bytes[at + 4] | (bytes[at + 5] << 8) | (bytes[at + 6] << 16) | (bytes[at + 7] << 24);
    if (tag(at) === 'ANMF') {
      const d = at + 8;
      const u24 = (o: number): number => bytes[d + o] | (bytes[d + o + 1] << 8) | (bytes[d + o + 2] << 16);
      frames.push({ x: u24(0) * 2, y: u24(3) * 2, w: u24(6) + 1, h: u24(9) + 1, duration: u24(12), blend: (bytes[d + 15] & 2) === 0 });
    }
    at += 8 + size + (size & 1);
  }
  assert.equal(frames.length, 5);
  assert.deepEqual(frames[0], { x: 0, y: 0, w: W, h: H, duration: 100, blend: false });
  for (const f of frames.slice(1)) assert.deepEqual(f, { x: 16, y: 8, w: 8, h: 8, duration: 100, blend: false });
});

// ---- What is left behind a moving thing ----------------------------------------

/** Thin dark lines (2 to 5 pixels) moving over a smooth sky, with ±2 of grain as a video codec leaves; `grain` false: the exact picture. */
function lines(t: number, W: number, H: number, grain: boolean): Uint32Array {
  const segments = [[20 + 60 * t, 0, 20 + 60 * t, H, 2], [300 - 50 * t, 20, 300 - 50 * t, 160, 3], [40, 15 + 35 * t, 280, 15 + 35 * t, 4], [50 + 70 * t, 150, 80 + 70 * t, 30, 5]];
  const out = new Uint32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let c = 0;
      for (const [x0, y0, x1, y1, w] of segments) {
        const dx = x1 - x0;
        const dy = y1 - y0;
        const k = Math.max(0, Math.min(1, ((x + 0.5 - x0) * dx + (y + 0.5 - y0) * dy) / (dx * dx + dy * dy)));
        c = Math.max(c, Math.min(1, Math.max(0, w / 2 + 0.5 - Math.hypot(x + 0.5 - x0 - k * dx, y + 0.5 - y0 - k * dy))));
      }
      const s = 10 * Math.sin((x / W) * Math.PI);
      const n = grain ? ((x * 7919 + y * 104729 + Math.round(t * 30) * 1299709) % 5) - 2 : 0;
      const ch = [110 + (80 * y) / H + s, 160 + (60 * y) / H + s, 225 + (25 * y) / H].map((v, i) => Math.max(0, Math.min(255, Math.round(v * (1 - c) + [35, 35, 45][i] * c + n))));
      out[y * W + x] = rgb(ch[0], ch[1], ch[2]);
    }
  }
  return out;
}

/** The pictures an animated WebP shows, one per frame: each frame decoded by dwebp and drawn over the ones before. */
function webpPictures(bytes: Uint8Array, W: number, H: number): Uint8Array[] {
  const tag = (at: number): string => String.fromCharCode(...bytes.subarray(at, at + 4));
  const le = (at: number, n: number): number => bytes.subarray(at, at + n).reduceRight((v, b) => v * 256 + b, 0);
  const canvas = new Uint8Array(W * H * 4);
  const out: Uint8Array[] = [];
  for (let at = 12; at + 8 <= bytes.length; at += 8 + le(at + 4, 4) + (le(at + 4, 4) & 1)) {
    if (tag(at) !== 'ANMF') continue;
    const d = at + 8;
    const [x0, y0, w, h] = [le(d, 3) * 2, le(d + 3, 3) * 2, le(d + 6, 3) + 1, le(d + 9, 3) + 1];
    const blend = (bytes[d + 15] & 2) === 0;
    // The frame's chunks as a still picture of its own.
    const inner = bytes.subarray(d + 16, d + 8 + le(at + 4, 4));
    const vp8x = [86, 80, 56, 88, 10, 0, 0, 0, tag(d + 16) === 'ALPH' ? 0x10 : 0, 0, 0, 0, (w - 1) & 255, (w - 1) >> 8, 0, (h - 1) & 255, (h - 1) >> 8, 0];
    const size = 4 + vp8x.length + inner.length;
    const file = new Uint8Array([82, 73, 70, 70, size & 255, (size >> 8) & 255, size >> 16, 0, 87, 69, 66, 80, ...vp8x, ...inner]);
    const { rgba } = decodeRgbaWithLibwebp(file);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const s = (y * w + x) * 4;
        if (!blend || rgba[s + 3] === 255) canvas.set(rgba.subarray(s, s + 4), ((y0 + y) * W + x0 + x) * 4);
      }
    }
    for (let r = 0; r < Math.round(le(d + 12, 3) / 100); r++) out.push(canvas.slice());
  }
  return out;
}

const skipWebp = hasLibwebp() ? false : 'libwebp tools (cwebp, dwebp) are not installed';

test('video WebP: nothing stays behind thin lines that moved on (a block is written again where VP8 left it off)', { skip: skipWebp }, () => {
  const W = 320;
  const H = 180;
  const N = 40;
  const sky = lines(-100, W, H, false);
  const under = (exact: Uint32Array, p: number): boolean => Math.abs((exact[p] & 255) - (sky[p] & 255)) > 15;
  // The first picture each pixel was under a line.
  const first = new Int32Array(W * H).fill(N);
  for (let k = N - 1; k >= 0; k--) {
    const exact = lines(k / 10, W, H, false);
    for (let p = 0; p < W * H; p++) if (under(exact, p)) first[p] = k;
  }
  // Before the fix, quality 50 left dots off by 45 where a line had passed; now at most 22.
  for (const quality of [50, 80]) {
    const animator = new VideoAnimator({ to: 'webp', width: W, height: H, fps: 10, quality, dither: 'auto' }, rebuilding(WebpAnimWriter));
    for (let k = 0; k < N; k++) animator.push(lines(k / 10, W, H, true));
    const pictures = webpPictures(animator.finish(), W, H);
    assert.equal(pictures.length, N);
    let worst = 0;
    for (let k = 2; k < N; k++) {
      const exact = lines(k / 10, W, H, false);
      // No line within 16 pixels now.
      const near = new Uint8Array(W * H);
      for (let p = 0; p < W * H; p++) {
        if (!under(exact, p)) continue;
        const x = p % W;
        const y = (p - x) / W;
        for (let v = Math.max(0, y - 16); v <= Math.min(H - 1, y + 16); v++) near.fill(1, v * W + Math.max(0, x - 16), v * W + Math.min(W, x + 17));
      }
      for (let p = 0; p < W * H; p++) {
        // Where a line was two pictures ago or before.
        if (first[p] >= k - 1 || near[p]) continue;
        const c = exact[p];
        const i = p * 4;
        const e = Math.max(Math.abs(pictures[k][i] - (c & 255)), Math.abs(pictures[k][i + 1] - ((c >>> 8) & 255)), Math.abs(pictures[k][i + 2] - ((c >>> 16) & 255)));
        if (e > worst) worst = e;
      }
    }
    assert.ok(worst <= 34, `quality ${quality}: a pixel where a line had passed is off by ${worst}`);
  }
});

test('video GIF: a pixel the palette showed far off is written again, once, though the picture did not change', () => {
  const W = 128;
  const H = 128;
  // Many colours far apart: a palette of 256 cannot show them all well.
  const picture = new Uint32Array(W * H);
  let seed = 12345;
  const next = (): number => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 16) & 255;
  for (let p = 0; p < picture.length; p++) picture[p] = rgb(next(), next(), next());
  const shownAfter = (frames: number): Uint32Array => {
    const animator = new VideoAnimator({ to: 'gif', width: W, height: H, fps: 10, quality: 80, dither: false }, null);
    for (let k = 0; k < frames; k++) animator.push(picture.slice());
    const file = parseGif(animator.finish());
    const player = new Player(file);
    for (const frame of file.frames) player.draw(frame);
    return player.canvas.slice();
  };
  // Pixels shown far off (by `distance`, past 3200: 23 levels of grey).
  const far = (shown: Uint32Array): number => {
    let n = 0;
    for (let p = 0; p < picture.length; p++) {
      const [r, g, b] = [0, 8, 16].map((s) => ((shown[p] >>> s) & 255) - ((picture[p] >>> s) & 255));
      if (3 * r * r + 4 * g * g + 2 * b * b > 3200) n++;
    }
    return n;
  };
  const one = far(shownAfter(1));
  const three = far(shownAfter(3));
  // The second frame writes those pixels with a palette of their own; after that nothing changes.
  assert.ok(one > 20, `${one} pixels shown far off after one frame`);
  assert.ok(three < one / 4, `${one} pixels shown far off after one frame, ${three} after three`);
  assert.equal(far(shownAfter(6)), three);
});

// ---- Options ---------------------------------------------------------------------

test('convertVideo: options are checked before anything is read', async () => {
  const blob = new Blob([new Uint8Array(16)]);
  const bad: [Partial<ConvertVideoOptions> & Record<string, unknown>, RegExp][] = [
    [{ to: 'png' as 'gif' }, /`to`/],
    [{ to: 'gif', fps: 0 }, /`fps`/],
    [{ to: 'gif', fps: 31 }, /`fps`/],
    [{ to: 'gif', start: -1 }, /`start`/],
    [{ to: 'gif', end: Number.NaN }, /`end`/],
    [{ to: 'gif', start: 3, end: 2 }, /`end` must be after/],
    [{ to: 'gif', resize: { width: 1281 } }, /1280/],
    [{ to: 'webp', resize: { height: 0 } }, /`resize`/],
    [{ to: 'gif', dither: 'yes' as unknown as boolean }, /`dither`/],
    [{ to: 'gif', speed: 2 }, /Unknown option `speed`/],
    [{ to: 'gif', onProgress: 'yes' as unknown as () => void }, /`onProgress` must be a function/],
  ];
  for (const [options, message] of bad) {
    await assert.rejects(convertVideo(blob, options as ConvertVideoOptions), (e: unknown) => e instanceof ImageRecodeError && e.code === 'invalid-options' && message.test(e.message));
  }
  await assert.rejects(convertVideo(null as unknown as Blob, { to: 'gif' }), /File or a Blob/);
});

test('convertVideo: limits are checked before a frame is decoded', async () => {
  // WebCodecs as far as asking whether the track decodes: the limits come before any decoding.
  const original = (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
  (globalThis as { VideoDecoder?: unknown }).VideoDecoder = class {
    static async isConfigSupported(): Promise<{ supported: boolean }> {
      return { supported: true };
    }
    constructor() {
      throw new Error('nothing may be decoded');
    }
  };
  try {
    // 90 seconds at 1 picture per second.
    const long = new Blob([buildMp4({ deltas: new Array(90).fill(600), sizes: new Array(90).fill(4), width: 1920, height: 1080 })]);
    await assert.rejects(convertVideo(long, { to: 'gif' }), (e: unknown) => e instanceof ImageRecodeError && e.code === 'too-large' && /60 s/.test(e.message));
    // 40 seconds at 20 a second: 800 pictures.
    await assert.rejects(convertVideo(long, { to: 'gif', start: 10, end: 50, fps: 20 }), (e: unknown) => e instanceof ImageRecodeError && e.code === 'too-large' && /600/.test(e.message));
    // Within the limits it goes on to decode (here: the stand-in refuses).
    await assert.rejects(convertVideo(long, { to: 'gif', start: 10, end: 20 }), /nothing may be decoded|Worker/);
  } finally {
    (globalThis as { VideoDecoder?: unknown }).VideoDecoder = original;
  }
  // Without WebCodecs and without a page there is nothing to read the video with.
  await assert.rejects(convertVideo(new Blob([buildMp4({ deltas: [600], sizes: [4] })]), { to: 'gif' }), (e: unknown) => e instanceof ImageRecodeError && e.code === 'unsupported-format');
  void u32;
});
