// Helpers shared by the codec tests and the benchmark: the libwebp command
// line tools act as the reference decoder and encoder.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** True when the libwebp tools (dwebp, cwebp) are installed. */
export function hasLibwebp(): boolean {
  try {
    execFileSync('dwebp', ['-version'], { stdio: 'pipe' });
    execFileSync('cwebp', ['-version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/** Parse a binary PPM (P6, 8 bits per channel). */
export function readPpm(file: Uint8Array): { rgb: Uint8Array; width: number; height: number } {
  let pos = 0;
  const token = (): string => {
    while (file[pos] === 0x20 || file[pos] === 0x0a || file[pos] === 0x0d || file[pos] === 0x09) pos++;
    let s = '';
    while (pos < file.length && file[pos] > 0x20) s += String.fromCharCode(file[pos++]);
    return s;
  };
  if (token() !== 'P6') throw new Error('not a binary PPM');
  const width = Number(token());
  const height = Number(token());
  if (token() !== '255') throw new Error('only 8-bit PPM is supported');
  pos++; // single whitespace before the pixels
  return { rgb: file.subarray(pos, pos + width * height * 3), width, height };
}

export interface Decoded {
  width: number;
  height: number;
  /** RGB, as a viewer shows it (loop filter and chroma upsampling applied). */
  rgb: Uint8Array;
  /** Raw planes with the loop filter off: Y, then U, then V. */
  yuv: Uint8Array;
}

/** Decode a WebP file with dwebp. Throws if dwebp rejects the file. */
export function decodeWithLibwebp(webp: Uint8Array): Decoded {
  const dir = mkdtempSync(join(tmpdir(), 'image-recode-'));
  try {
    const file = join(dir, 'in.webp');
    writeFileSync(file, webp);
    execFileSync('dwebp', ['-quiet', file, '-ppm', '-o', join(dir, 'out.ppm')], { stdio: 'pipe' });
    execFileSync('dwebp', ['-quiet', '-nofilter', file, '-yuv', '-o', join(dir, 'out.yuv')], {
      stdio: 'pipe',
    });
    const { rgb, width, height } = readPpm(readFileSync(join(dir, 'out.ppm')));
    return { width, height, rgb: Uint8Array.from(rgb), yuv: readFileSync(join(dir, 'out.yuv')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Decode a WebP file to RGBA with dwebp (the alpha channel included). */
export function decodeRgbaWithLibwebp(webp: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const dir = mkdtempSync(join(tmpdir(), 'image-recode-'));
  try {
    const file = join(dir, 'in.webp');
    writeFileSync(file, webp);
    execFileSync('dwebp', ['-quiet', file, '-pam', '-o', join(dir, 'out.pam')], { stdio: 'pipe' });
    const pam = readFileSync(join(dir, 'out.pam'));
    const end = pam.indexOf('ENDHDR\n') + 7;
    const head = pam.subarray(0, end).toString('latin1');
    const width = Number(/WIDTH (\d+)/.exec(head)?.[1]);
    const height = Number(/HEIGHT (\d+)/.exec(head)?.[1]);
    if (!/DEPTH 4/.test(head)) throw new Error('expected an RGBA PAM file');
    return { width, height, rgba: Uint8Array.from(pam.subarray(end, end + width * height * 4)) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Encode RGBA pixels with cwebp at the given quality. */
export function encodeWithLibwebp(
  rgba: Uint8Array,
  width: number,
  height: number,
  quality: number,
): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), 'image-recode-'));
  try {
    const header = new TextEncoder().encode(`P6\n${width} ${height}\n255\n`);
    const ppm = new Uint8Array(header.length + width * height * 3);
    ppm.set(header);
    for (let i = 0, j = header.length; i < width * height * 4; i += 4) {
      ppm[j++] = rgba[i];
      ppm[j++] = rgba[i + 1];
      ppm[j++] = rgba[i + 2];
    }
    writeFileSync(join(dir, 'in.ppm'), ppm);
    execFileSync('cwebp', ['-quiet', '-q', String(quality), join(dir, 'in.ppm'), '-o', join(dir, 'out.webp')], {
      stdio: 'pipe',
    });
    return readFileSync(join(dir, 'out.webp'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Peak signal-to-noise ratio in dB between two equally sized 8-bit buffers. */
export function psnr(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) throw new Error('buffers differ in size');
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  if (sum === 0) return Infinity;
  return 10 * Math.log10((255 * 255 * a.length) / sum);
}
