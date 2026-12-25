// Compare this encoder with libwebp at equal accuracy.
//
//   node scripts/bench.ts <folder with PNG or JPEG files> [quality ...]
//
// Needs the libwebp command line tools (cwebp, dwebp) on PATH. For every image
// and quality it encodes with image-recode, measures PSNR against the source,
// then searches for the cwebp quality that gives the same PSNR and reports how
// much larger our file is. Nothing is written outside a temporary folder.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeWebp } from '../src/webp/encode.ts';
import { psnr, readPpm } from '../test/codec/reference.ts';

const [folder, ...rest] = process.argv.slice(2);
if (!folder) {
  console.error('usage: node scripts/bench.ts <folder> [quality ...]');
  process.exit(1);
}
const qualities = rest.length ? rest.map(Number) : [50, 75, 90];
const tmp = mkdtempSync(join(tmpdir(), 'image-recode-bench-'));
const run = (cmd: string, args: string[]): void => {
  execFileSync(cmd, args, { stdio: 'pipe' });
};

/** Decode any file cwebp can read into RGB, by way of a lossless WebP. */
function loadRgb(path: string): { rgb: Uint8Array; width: number; height: number } {
  const webp = join(tmp, 'src.webp');
  const ppm = join(tmp, 'src.ppm');
  run('cwebp', ['-quiet', '-lossless', '-exact', path, '-o', webp]);
  run('dwebp', ['-quiet', webp, '-ppm', '-o', ppm]);
  return readPpm(readFileSync(ppm));
}

function decodeRgb(webp: Uint8Array): Uint8Array {
  const file = join(tmp, 'out.webp');
  const ppm = join(tmp, 'out.ppm');
  writeFileSync(file, webp);
  run('dwebp', ['-quiet', file, '-ppm', '-o', ppm]);
  return readPpm(readFileSync(ppm)).rgb;
}

function libwebp(path: string, quality: number, rgb: Uint8Array): { size: number; db: number } {
  const file = join(tmp, 'ref.webp');
  run('cwebp', ['-quiet', '-q', String(quality), path, '-o', file]);
  const bytes = readFileSync(file);
  return { size: bytes.length, db: psnr(rgb, decodeRgb(bytes)) };
}

const files = readdirSync(folder)
  .filter((f) => /\.(png|jpe?g)$/i.test(f))
  .sort();
const ratios: number[] = [];
const speeds: number[] = [];
console.log('image            q   bytes    PSNR   libwebp bytes at same PSNR   ratio   ms');
for (const name of files) {
  const path = join(folder, name);
  const { rgb, width, height } = loadRgb(path);
  const rgba = new Uint8Array(width * height * 4).fill(255);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
    rgba[j] = rgb[i];
    rgba[j + 1] = rgb[i + 1];
    rgba[j + 2] = rgb[i + 2];
  }
  for (const quality of qualities) {
    const t0 = performance.now();
    const ours = encodeWebp({ data: rgba, width, height }, { quality });
    const ms = performance.now() - t0;
    const db = psnr(rgb, decodeRgb(ours));

    // Bisect cwebp's quality until its PSNR brackets ours, then interpolate.
    let lo = 0;
    let hi = 100;
    let a = libwebp(path, lo, rgb);
    let b = libwebp(path, hi, rgb);
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      const m = libwebp(path, mid, rgb);
      if (m.db < db) {
        lo = mid;
        a = m;
      } else {
        hi = mid;
        b = m;
      }
    }
    const t = b.db === a.db ? 0 : Math.min(1, Math.max(0, (db - a.db) / (b.db - a.db)));
    const same = a.size + t * (b.size - a.size);
    const ratio = ours.length / same;
    ratios.push(ratio);
    speeds.push((width * height) / 1e6 / (ms / 1000));
    console.log(
      `${name.padEnd(16)} ${String(quality).padStart(3)} ${String(ours.length).padStart(7)} ` +
        `${db.toFixed(2).padStart(7)} ${same.toFixed(0).padStart(12)} (q${lo}-${hi})`.padEnd(40) +
        `${((ratio - 1) * 100).toFixed(1).padStart(6)}% ${ms.toFixed(0).padStart(5)}`,
    );
  }
}
rmSync(tmp, { recursive: true, force: true });
const mean = ratios.reduce((s, r) => s + r, 0) / ratios.length;
const worst = Math.max(...ratios);
const best = Math.min(...ratios);
const mps = speeds.reduce((s, r) => s + r, 0) / speeds.length;
console.log(
  `\n${files.length} images x ${qualities.length} qualities: mean ${((mean - 1) * 100).toFixed(1)}%, ` +
    `best ${((best - 1) * 100).toFixed(1)}%, worst ${((worst - 1) * 100).toFixed(1)}% larger than libwebp; ` +
    `${mps.toFixed(1)} megapixels per second`,
);
