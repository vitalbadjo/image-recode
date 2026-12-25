// Changing the metadata blocks of an existing file while every other byte,
// the compressed image included, stays where it is.

import { ImageRecodeError } from '../errors.ts';
import type { ImageFormat } from '../signature.ts';
import {
  EXIF_PREFIX,
  PHOTOSHOP_PREFIX,
  PNG_XMP_KEYWORD,
  XMP_PREFIX,
  ascii,
  concat,
  crc32,
  readBlocks,
  startsWith,
  tagAt,
  writeWebp,
} from './container.ts';

/**
 * A change to the blocks of a file: bytes replace or add a block, null
 * removes it, a missing key leaves it as it is.
 */
export interface BlockChange {
  exif?: Uint8Array | null;
  xmp?: Uint8Array | null;
  /** JPEG only: rewrite the Photoshop block (the payload after its name). */
  photoshop?: (payload: Uint8Array) => Uint8Array;
}

const tooLarge = (what: string): ImageRecodeError =>
  new ImageRecodeError('metadata-too-large', `${what} would be larger than a JPEG segment can hold (64 KB).`);

function changeJpeg(file: Uint8Array, change: BlockChange): Uint8Array {
  const segment = (marker: number, prefix: Uint8Array, data: Uint8Array, what: string): Uint8Array => {
    const length = 2 + prefix.length + data.length;
    if (length > 0xffff) throw tooLarge(what);
    return concat([Uint8Array.of(0xff, marker, length >> 8, length & 255), prefix, data]);
  };
  const parts: Uint8Array[] = [file.subarray(0, 2)];
  let exifDone = change.exif === undefined;
  let xmpDone = change.xmp === undefined;
  /** Index in `parts` after the start marker and the JFIF header. */
  let front = 1;
  let at = 2;
  while (at + 4 <= file.length && file[at] === 0xff) {
    const marker = file[at + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const bare = marker === 0xff || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01;
    const length = bare ? 0 : (file[at + 2] << 8) | file[at + 3];
    const end = marker === 0xff ? at + 1 : at + 2 + length;
    if (!bare && (length < 2 || end > file.length)) break;
    const payload = file.subarray(at + 4, end);
    let replaced: Uint8Array | null | undefined;
    if (marker === 0xe1 && !exifDone && startsWith(payload, EXIF_PREFIX)) {
      exifDone = true;
      replaced = change.exif ? segment(0xe1, EXIF_PREFIX, change.exif, 'The EXIF block') : null;
    } else if (marker === 0xe1 && !xmpDone && startsWith(payload, XMP_PREFIX)) {
      xmpDone = true;
      replaced = change.xmp ? segment(0xe1, XMP_PREFIX, change.xmp, 'The XMP packet') : null;
    } else if (marker === 0xe1 && change.xmp !== undefined && startsWith(payload, XMP_PREFIX)) {
      // A second packet is not read by anyone; left alone it would keep the old values.
      replaced = null;
    } else if (marker === 0xed && change.photoshop && startsWith(payload, PHOTOSHOP_PREFIX)) {
      const inner = payload.subarray(PHOTOSHOP_PREFIX.length);
      const edited = change.photoshop(inner);
      if (edited !== inner) replaced = segment(0xed, PHOTOSHOP_PREFIX, edited, 'The IPTC block');
    }
    if (replaced === undefined) parts.push(file.subarray(at, end));
    else if (replaced) parts.push(replaced);
    if (marker === 0xe0 && parts.length === 2) front = 2;
    at = end;
  }
  parts.push(file.subarray(at));
  // Blocks the file did not have yet go to the front, EXIF first.
  const added: Uint8Array[] = [];
  if (!exifDone && change.exif) added.push(segment(0xe1, EXIF_PREFIX, change.exif, 'The EXIF block'));
  if (!xmpDone && change.xmp) added.push(segment(0xe1, XMP_PREFIX, change.xmp, 'The XMP packet'));
  parts.splice(front, 0, ...added);
  return concat(parts);
}

function changePng(file: Uint8Array, change: BlockChange): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(ascii(type), 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const exifChunk = (data: Uint8Array): Uint8Array => chunk('eXIf', data);
  const xmpChunk = (data: Uint8Array): Uint8Array =>
    chunk('iTXt', concat([PNG_XMP_KEYWORD, Uint8Array.of(0, 0, 0, 0), data]));
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const parts: Uint8Array[] = [file.subarray(0, 8)];
  let exifDone = change.exif === undefined;
  let xmpDone = change.xmp === undefined;
  let at = 8;
  while (at + 12 <= file.length) {
    const length = view.getUint32(at);
    const end = at + 12 + length;
    if (end > file.length) break;
    const type = tagAt(file, at + 4);
    const data = file.subarray(at + 8, at + 8 + length);
    if (type === 'eXIf' && !exifDone) {
      exifDone = true;
      if (change.exif) parts.push(exifChunk(change.exif));
    } else if (type === 'iTXt' && !xmpDone && startsWith(data, PNG_XMP_KEYWORD)) {
      xmpDone = true;
      if (change.xmp) parts.push(xmpChunk(change.xmp));
    } else {
      parts.push(file.subarray(at, end));
    }
    at = end;
  }
  parts.push(file.subarray(at));
  // New blocks go right after the header chunk, which is always first.
  const added: Uint8Array[] = [];
  if (!exifDone && change.exif) added.push(exifChunk(change.exif));
  if (!xmpDone && change.xmp) added.push(xmpChunk(change.xmp));
  parts.splice(2, 0, ...added);
  return concat(parts);
}

/**
 * Replace, add or remove EXIF and XMP in a file. Everything else, the
 * compressed image included, is copied byte for byte.
 */
export function changeBlocks(file: Uint8Array, format: ImageFormat, change: BlockChange): Uint8Array {
  if (format === 'jpeg') return changeJpeg(file, change);
  if (format === 'png') return changePng(file, change);
  const now = readBlocks(file) ?? {};
  const exif = change.exif === undefined ? now.exif : (change.exif ?? undefined);
  const xmp = change.xmp === undefined ? now.xmp : (change.xmp ?? undefined);
  if (exif === now.exif && xmp === now.xmp) return file;
  return writeWebp(file, { exif, xmp });
}
