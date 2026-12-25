// Compare this encoder with libwebp at equal accuracy.
//
//   node scripts/bench.ts <folder with PNG or JPEG files> [quality ...] [--old]
//
// Needs the libwebp command line tools (cwebp, dwebp) on PATH. For every image
// and quality it encodes with image-recode, measures the result against the
// source, then searches for the cwebp quality that gives the same accuracy and
// reports how much larger our file is. Two measures of accuracy are used, so
// that a gain in one is not bought with a loss in the other:
//   PSNR  peak signal-to-noise ratio over R, G and B
//   SSIM  structural similarity of the luma, mean over 8x8 windows
// Images with transparency are compared as a viewer shows them, laid over a
// grey background; both encoders store the alpha channel without loss.
// `--old` codes with 16x16 prediction only, as the first version did.
// Nothing is written outside a temporary folder.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeWebp } from '../src/webp/encode.ts';
import { psnr } from '../test/codec/reference.ts';

const args = process.argv.slice(2);
const old = args.includes('--old');
const [folder, ...rest] = args.filter((a) => a !== '--old');
if (!folder) {
  console.error('usage: node scripts/bench.ts <folder> [quality ...] [--old]');
  process.exit(1);
}
const qualities = rest.length ? rest.map(Number) : [50, 75, 90];
const tmp = mkdtempSync(join(tmpdir(), 'image-recode-bench-'));
const run = (cmd: string, args: string[]): void => {
  execFileSync(cmd, args, { stdio: 'pipe' });
};

interface Picture {
  width: number;
  height: number;
  rgba: Uint8Array;
}

/** Decode a WebP file to RGBA with dwebp. */
function decode(file: string): Picture {
  const out = join(tmp, 'dec.pam');
  run('dwebp', ['-quiet', file, '-pam', '-o', out]);
  const pam = readFileSync(out);
  const end = pam.indexOf('ENDHDR\n') + 7;
  const head = pam.subarray(0, end).toString('latin1');
  const width = Number(/WIDTH (\d+)/.exec(head)?.[1]);
  const height = Number(/HEIGHT (\d+)/.exec(head)?.[1]);
  return { width, height, rgba: new Uint8Array(pam.subarray(end, end + width * height * 4)) };
}

/** What a viewer shows: the picture over a mid-grey background, as RGB. */
function shown(rgba: Uint8Array): Uint8Array {
  const rgb = new Uint8Array((rgba.length / 4) * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    const a = rgba[i + 3];
    for (let c = 0; c < 3; c++) rgb[j + c] = Math.round((rgba[i + c] * a + 128 * (255 - a)) / 255);
  }
  return rgb;
}

function luma(rgb: Uint8Array): Float32Array {
  const y = new Float32Array(rgb.length / 3);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j++) y[j] = 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2];
  return y;
}

/** Mean SSIM of the luma over 8x8 windows, stepped by 4 pixels. */
function ssim(a: Float32Array, b: Float32Array, width: number, height: number): number {
  const C1 = 6.5025;
  const C2 = 58.5225;
  let sum = 0;
  let count = 0;
  for (let y = 0; y + 8 <= height; y += 4) {
    for (let x = 0; x + 8 <= width; x += 4) {
      let sa = 0;
      let sb = 0;
      let saa = 0;
      let sbb = 0;
      let sab = 0;
      for (let r = 0; r < 8; r++) {
        let p = (y + r) * width + x;
        for (let c = 0; c < 8; c++, p++) {
          const u = a[p];
          const v = b[p];
          sa += u;
          sb += v;
          saa += u * u;
          sbb += v * v;
          sab += u * v;
        }
      }
      const ma = sa / 64;
      const mb = sb / 64;
      const va = saa / 64 - ma * ma;
      const vb = sbb / 64 - mb * mb;
      const cov = sab / 64 - ma * mb;
      sum += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
      count++;
    }
  }
  return count ? sum / count : 1;
}

interface Measured {
  size: number;
  psnr: number;
  ssim: number;
}

const files = readdirSync(folder)
  .filter((f) => /\.(png|jpe?g)$/i.test(f))
  .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
const totals = new Map<string, { psnr: number[]; ssim: number[]; mps: number[] }>();
console.log('image             q    bytes   PSNR   SSIM   vs libwebp at equal PSNR / SSIM     ms');
for (const name of files) {
  const path = join(folder, name);
  const source = join(tmp, 'src.webp');
  run('cwebp', ['-quiet', '-lossless', '-exact', path, '-o', source]);
  const { rgba, width, height } = decode(source);
  let transparent = false;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 255) {
      transparent = true;
      break;
    }
  }
  const reference = shown(rgba);
  const referenceLuma = luma(reference);
  const measure = (file: string, size: number): Measured => {
    const rgb = shown(decode(file).rgba);
    return { size, psnr: psnr(reference, rgb), ssim: ssim(referenceLuma, luma(rgb), width, height) };
  };
  /** cwebp results by quality, computed once per image. */
  const cache = new Map<number, Measured>();
  const libwebp = (quality: number): Measured => {
    let m = cache.get(quality);
    if (!m) {
      const file = join(tmp, 'ref.webp');
      run('cwebp', ['-quiet', '-q', String(quality), path, '-o', file]);
      m = measure(file, readFileSync(file).length);
      cache.set(quality, m);
    }
    return m;
  };
  /** Bytes libwebp needs to reach the given value of a metric (bisect, then interpolate). */
  const sizeAt = (key: 'psnr' | 'ssim', value: number): number => {
    let lo = 0;
    let hi = 100;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (libwebp(mid)[key] < value) lo = mid;
      else hi = mid;
    }
    const a = libwebp(lo);
    const b = libwebp(hi);
    const t = b[key] === a[key] ? 0 : Math.min(1, Math.max(0, (value - a[key]) / (b[key] - a[key])));
    return a.size + t * (b.size - a.size);
  };

  for (const quality of qualities) {
    const t0 = performance.now();
    const ours = encodeWebp({ data: rgba, width, height }, { quality, tuning: old ? { only16x16: true } : undefined });
    const ms = performance.now() - t0;
    const file = join(tmp, 'out.webp');
    writeFileSync(file, ours);
    const m = measure(file, ours.length);
    const byPsnr = ours.length / sizeAt('psnr', m.psnr);
    const bySsim = ours.length / sizeAt('ssim', m.ssim);
    const group = totals.get(transparent ? 'transparent' : 'opaque') ?? { psnr: [], ssim: [], mps: [] };
    totals.set(transparent ? 'transparent' : 'opaque', group);
    group.psnr.push(byPsnr);
    group.ssim.push(bySsim);
    group.mps.push((width * height) / 1e6 / (ms / 1000));
    const percent = (r: number): string => `${((r - 1) * 100).toFixed(1).padStart(6)}%`;
    console.log(
      `${name.padEnd(16)} ${String(quality).padStart(3)} ${String(ours.length).padStart(8)} ${m.psnr.toFixed(2).padStart(6)} ` +
        `${m.ssim.toFixed(4)}   ${percent(byPsnr)} / ${percent(bySsim)}`.padEnd(46) +
        `${ms.toFixed(0).padStart(5)}`,
    );
  }
}
rmSync(tmp, { recursive: true, force: true });
const mean = (list: number[]): number => list.reduce((s, r) => s + r, 0) / list.length;
const span = (list: number[]): string =>
  `mean ${((mean(list) - 1) * 100).toFixed(1)}%, best ${((Math.min(...list) - 1) * 100).toFixed(1)}%, worst ${((Math.max(...list) - 1) * 100).toFixed(1)}%`;
console.log(old ? '\n16x16 prediction only (--old)' : '');
for (const [name, group] of totals) {
  console.log(
    `${name}, ${group.psnr.length} encodes. Size against libwebp at equal PSNR: ${span(group.psnr)}; ` +
      `at equal SSIM: ${span(group.ssim)}; ${mean(group.mps).toFixed(1)} megapixels per second`,
  );
}
