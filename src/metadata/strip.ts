// Removing all metadata from a file without re-encoding it. Works on the
// blocks of the container, so damaged metadata is removed like any other.
// Kept: the image itself and what it needs to look the same, that is the
// colour profile and, for a picture stored turned, its orientation.

import { ImageRecodeError } from '../errors.ts';
import { detectFormat } from '../signature.ts';
import { EXIF_PREFIX, ascii, concat, crc32, readBlocks, startsWith, tagAt, webpChunks, writeWebp } from './container.ts';
import { Tiff } from './tiff.ts';

const JFIF = ascii('JFIF\0');
const MPF = ascii('MPF\0');

/** PNG chunks that carry the image or change how it is shown. Everything else is removed. */
const PNG_KEEP = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP', 'mDCV', 'cLLI',
  'bKGD', 'hIST', 'pHYs', 'sPLT', 'acTL', 'fcTL', 'fdAT',
]);
/** The same for WebP. */
const WEBP_KEEP = new Set(['VP8 ', 'VP8L', 'ALPH', 'ICCP', 'ANIM', 'ANMF']);

function stripJpeg(file: Uint8Array, exif: Uint8Array | null): Uint8Array {
  const parts: Uint8Array[] = [file.subarray(0, 2)];
  /** Index in `parts` after the start marker and the JFIF header. */
  let front = 1;
  let afterMpf = false;
  let at = 2;
  while (at + 4 <= file.length && file[at] === 0xff) {
    const marker = file[at + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const bare = marker === 0xff || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01;
    const length = bare ? 0 : (file[at + 2] << 8) | file[at + 3];
    const end = marker === 0xff ? at + 1 : at + 2 + length;
    if (!bare && (length < 2 || end > file.length)) break;
    const payload = file.subarray(at + 4, end);
    // Application segments and comments are metadata, except the JFIF header,
    // APP2 (colour profile, multi-picture index, gain-map data) and APP14
    // (Adobe: tells how the colours are stored).
    const isApp = marker >= 0xe0 && marker <= 0xef;
    const keep =
      !(isApp || marker === 0xfe) ||
      marker === 0xe2 ||
      marker === 0xee ||
      (marker === 0xe0 && startsWith(payload, JFIF));
    if (keep) {
      parts.push(file.subarray(at, end));
      if (marker === 0xe0 && parts.length === 2) front = 2;
      if (marker === 0xe2 && startsWith(payload, MPF)) afterMpf = true;
    } else if (afterMpf) {
      // The multi-picture index counts bytes from its own position to the
      // pictures stored after this one, so nothing behind it may move:
      // the segment becomes an empty comment of the same length.
      const blank = new Uint8Array(end - at);
      blank.set([0xff, 0xfe, file[at + 2], file[at + 3]]);
      parts.push(blank);
    }
    at = end;
  }
  parts.push(file.subarray(at));
  if (exif) {
    const length = 2 + EXIF_PREFIX.length + exif.length;
    parts.splice(front, 0, Uint8Array.of(0xff, 0xe1, length >> 8, length & 255), EXIF_PREFIX, exif);
  }
  return concat(parts);
}

function stripPng(file: Uint8Array, exif: Uint8Array | null): Uint8Array {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const parts: Uint8Array[] = [file.subarray(0, 8)];
  let at = 8;
  while (at + 12 <= file.length) {
    const end = at + 12 + view.getUint32(at);
    if (end > file.length) break;
    if (PNG_KEEP.has(tagAt(file, at + 4))) parts.push(file.subarray(at, end));
    at = end;
  }
  parts.push(file.subarray(at));
  if (exif) {
    const chunk = new Uint8Array(12 + exif.length);
    const out = new DataView(chunk.buffer);
    out.setUint32(0, exif.length);
    chunk.set(ascii('eXIf'), 4);
    chunk.set(exif, 8);
    out.setUint32(8 + exif.length, crc32(chunk.subarray(4, 8 + exif.length)));
    // Right after the header chunk, which is always first.
    parts.splice(2, 0, chunk);
  }
  return concat(parts);
}

function stripWebp(file: Uint8Array, exif: Uint8Array | null): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array(12)];
  let image = false;
  for (const [tag, data] of webpChunks(file, true)) {
    image ||= tag === 'VP8 ' || tag === 'VP8L';
    let body = data;
    if (tag === 'VP8X') {
      // Clear the "has EXIF" and "has XMP" flags.
      body = new Uint8Array(data);
      body[0] &= ~0x0c;
    } else if (!WEBP_KEEP.has(tag)) {
      continue;
    }
    const head = new Uint8Array(8);
    head.set(ascii(tag));
    new DataView(head.buffer).setUint32(4, body.length, true);
    parts.push(head, body);
    if (body.length & 1) parts.push(new Uint8Array(1));
  }
  if (!image) throw new ImageRecodeError('metadata-invalid', 'This WebP file is damaged: it has no image data.');
  const out = concat(parts);
  out.set(ascii('RIFF'), 0);
  new DataView(out.buffer).setUint32(4, out.length - 8, true);
  out.set(ascii('WEBP'), 8);
  return exif ? writeWebp(out, { exif }) : out;
}

/** The orientation an EXIF block asks for; 1 (upright) when it has none or cannot be read. */
function orientationOf(exif: Uint8Array): number {
  try {
    const tiff = new Tiff(exif);
    const entry = tiff.read(tiff.root)?.entries.find((e) => e.tag === 0x0112);
    const value = entry && tiff.value(entry);
    const turn = value?.length === 2 ? new DataView(value.buffer, value.byteOffset, 2).getUint16(0, tiff.little) : 1;
    return turn >= 2 && turn <= 8 ? turn : 1;
  } catch {
    return 1;
  }
}

/**
 * A picture stored turned keeps a minimal EXIF block: a little-endian
 * header and one directory with nothing but the orientation.
 */
const orientationOnly = (turn: number): Uint8Array =>
  Uint8Array.of(0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, turn, 0, 0, 0, 0, 0, 0, 0);

/**
 * Remove all metadata from an encoded file.
 * @returns the new file; the same array when there was nothing to remove
 */
export function stripAll(file: Uint8Array): Uint8Array {
  const format = detectFormat(file);
  const blocks = readBlocks(file);
  if (!format || !blocks) {
    throw new ImageRecodeError('unsupported-format', 'Metadata can be removed from JPEG, PNG and WebP files only.');
  }
  const turn = blocks.exif ? orientationOf(blocks.exif) : 1;
  const exif = turn === 1 ? null : orientationOnly(turn);
  const out =
    format === 'jpeg' ? stripJpeg(file, exif) : format === 'png' ? stripPng(file, exif) : stripWebp(file, exif);
  return out.length === file.length && out.every((byte, i) => byte === file[i]) ? file : out;
}
