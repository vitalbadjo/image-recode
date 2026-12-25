// Independent tools used to check metadata: Pillow (through pil.py) reads and
// writes EXIF and XMP on its own, webpmux edits WebP containers.

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PIL = fileURLToPath(new URL('./pil.py', import.meta.url));

export function hasPillow(): boolean {
  try {
    execFileSync('python3', ['-I', '-c', 'import PIL'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

export function hasWebpmux(): boolean {
  try {
    execFileSync('webpmux', ['-version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/** Run pil.py with the given arguments and return what it printed. */
export function pil(...args: string[]): string {
  return execFileSync('python3', ['-I', PIL, ...args], { stdio: 'pipe', maxBuffer: 1 << 28 }).toString();
}

/** What Pillow sees in a file. Tag numbers are decimal strings. */
export interface Inspection {
  error?: string;
  format: string;
  mode: string;
  size: [number, number];
  byteOrder: string | null;
  exifBytes: number;
  ifd0: Record<string, string>;
  exif: Record<string, string>;
  gps: Record<string, string>;
  xmp: string | null;
  /** IPTC data sets as "record:dataset". */
  iptc: Record<string, string>;
  /** Checksum of the decoded pixels. */
  pixels: string;
  /** Checksum of the colour profile, if the file has one. */
  icc: string | null;
}

export function inspect(paths: string[]): Inspection[] {
  return JSON.parse(pil('inspect', ...paths)) as Inspection[];
}
