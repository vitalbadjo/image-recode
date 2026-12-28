// Make test/browser/hlg-patches.mov: two seconds of HEVC Main 10, HLG, BT.2020,
// with flat fields of known values, for the colour check of video.html.
//
//   node scripts/hlg-patches.mjs
//
// Needs ffmpeg with libx265 on PATH (a tool for this file only; the library
// and its tests do not need it). The fields are written as exact 10-bit
// Y'CbCr codes (limited range) at CRF 1 and level 3.1: inside each field a
// decoder gives back these codes exactly (checked with ffmpeg). Lossless
// x265 writes level 8.5, which Safari's VideoDecoder refuses.
// test/browser/video.html holds the same table.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Name and HLG signal R', G', B' (0..1) of each field, left to right, top to bottom. */
export const PATCHES = [
  ['grey 0.25', [0.25, 0.25, 0.25]],
  ['grey 0.50', [0.5, 0.5, 0.5]],
  ['grey 0.75 (reference white)', [0.75, 0.75, 0.75]],
  ['grey 1.00 (peak)', [1, 1, 1]],
  ['red', [0.75, 0.25, 0.25]],
  ['green', [0.25, 0.75, 0.25]],
  ['blue', [0.25, 0.25, 0.75]],
  ['skin', [0.75, 0.55, 0.45]],
];
const WIDTH = 640;
const HEIGHT = 360;
const COLUMNS = 4;

/** BT.2020 non-constant luminance, 10 bits, limited range. */
function codes([r, g, b]) {
  const y = 0.2627 * r + 0.678 * g + 0.0593 * b;
  const cb = (b - y) / 1.8814;
  const cr = (r - y) / 1.4746;
  return [Math.round(64 + 876 * y), Math.round(512 + 896 * cb), Math.round(512 + 896 * cr)];
}

function frame() {
  const luma = new Uint16Array(WIDTH * HEIGHT);
  const cb = new Uint16Array((WIDTH / 2) * (HEIGHT / 2));
  const cr = new Uint16Array(cb.length);
  const pw = WIDTH / COLUMNS;
  const ph = HEIGHT / (PATCHES.length / COLUMNS);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const [Y, U, V] = codes(PATCHES[Math.floor(y / ph) * COLUMNS + Math.floor(x / pw)][1]);
      luma[y * WIDTH + x] = Y;
      if (!(x & 1) && !(y & 1)) {
        const c = (y / 2) * (WIDTH / 2) + x / 2;
        cb[c] = U;
        cr[c] = V;
      }
    }
  }
  return Buffer.concat([luma, cb, cr].map((plane) => Buffer.from(plane.buffer)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [name, signal] of PATCHES) console.log(name.padEnd(28), signal.join(' '), '->', codes(signal).join(' '));
  const out = fileURLToPath(new URL('../test/browser/hlg-patches.mov', import.meta.url));
  const ffmpeg = spawn('ffmpeg', [
    '-y', '-loglevel', 'error',
    // The input is tagged as what it is: untagged, ffmpeg would convert it to the output's colours.
    '-f', 'rawvideo', '-pix_fmt', 'yuv420p10le', '-s', `${WIDTH}x${HEIGHT}`, '-r', '10',
    '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-color_range', 'tv', '-i', '-',
    '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-profile:v', 'main10', '-tag:v', 'hvc1',
    '-x265-params', 'crf=1:level-idc=3.1:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc:range=limited:log-level=error',
    '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-color_range', 'tv',
    out,
  ], { stdio: ['pipe', 'inherit', 'inherit'] });
  const picture = frame();
  for (let i = 0; i < 20; i++) ffmpeg.stdin.write(picture);
  ffmpeg.stdin.end();
  ffmpeg.on('exit', (code) => {
    console.log(code === 0 ? `wrote ${out}` : `ffmpeg failed (${code})`);
    process.exitCode = code ?? 1;
  });
}
