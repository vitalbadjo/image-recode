// Pillow (libjpeg) opens what the JPEG encoder writes: a decoder that shares
// no code with this library.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = `
import json, sys
from PIL import Image
im = Image.open(sys.argv[1])
im.load()
open(sys.argv[2], 'wb').write(im.convert('RGB').tobytes())
print(json.dumps({'format': im.format, 'mode': im.mode, 'width': im.size[0], 'height': im.size[1], 'progressive': bool(im.info.get('progressive')), 'jfif': im.info.get('jfif')}))
`;

export interface DecodedJpeg {
  format: string;
  mode: string;
  width: number;
  height: number;
  progressive: boolean;
  jfif: number | null;
  rgb: Uint8Array;
}

/** Decode a JPEG file with Pillow. Throws if Pillow rejects the file. */
export function decodeWithPillow(jpeg: Uint8Array): DecodedJpeg {
  const dir = mkdtempSync(join(tmpdir(), 'image-recode-'));
  try {
    writeFileSync(join(dir, 'in.jpg'), jpeg);
    const facts = execFileSync('python3', ['-I', '-c', SCRIPT, join(dir, 'in.jpg'), join(dir, 'out.rgb')], { stdio: 'pipe' });
    return { ...(JSON.parse(facts.toString()) as Omit<DecodedJpeg, 'rgb'>), rgb: Uint8Array.from(readFileSync(join(dir, 'out.rgb'))) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The segments of a JPEG file up to the image data: [marker, payload]. */
export function segments(jpeg: Uint8Array): [number, Uint8Array][] {
  const found: [number, Uint8Array][] = [];
  for (let at = 2; at + 4 <= jpeg.length && jpeg[at] === 0xff; ) {
    const length = (jpeg[at + 2] << 8) | jpeg[at + 3];
    found.push([jpeg[at + 1], jpeg.subarray(at + 4, at + 2 + length)]);
    if (jpeg[at + 1] === 0xda) break;
    at += 2 + length;
  }
  return found;
}

/**
 * A checksum of 64 bits as 16 hex digits. Not SHA-256 because the manual page
 * makes the same sum on a phone over plain http, where crypto.subtle is absent.
 */
export function checksum(bytes: Uint8Array): string {
  let a = 0x811c9dc5;
  let b = bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    a = Math.imul(a ^ bytes[i], 0x01000193);
    b = (Math.imul(b ^ bytes[i], 0x9e3779b1) + i) | 0;
    b = (b << 13) | (b >>> 19);
  }
  return [a, b].map((part) => (part >>> 0).toString(16).padStart(8, '0')).join('');
}

/**
 * Pixels made with whole numbers only, so that every JavaScript engine makes
 * the same ones: gradients, a noisy checkerboard and a see-through right edge.
 */
export function pattern(width: number, height: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  let seed = 1;
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += 4) {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      const noisy = ((x >> 5) + (y >> 5)) & 1;
      data[i] = (x * 5 + y * 3) & 255;
      data[i + 1] = (((x * x) >> 6) + y) & 255;
      data[i + 2] = noisy ? seed >>> 24 : 255 - ((x + y) & 255);
      data[i + 3] = x >= width - 24 ? (seed >>> 16) & 255 : 255;
    }
  }
  return data;
}
