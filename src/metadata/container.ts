// Where JPEG, PNG and WebP files keep EXIF and XMP, for reading and writing.
// JPEG: APP1 segments. PNG: 'eXIf' and 'iTXt' chunks. WebP: 'EXIF' and
// 'XMP ' chunks of the extended format (RFC 9649, section 2.7).

import { ImageRecodeError } from '../errors.ts';
import { detectFormat, type ImageFormat } from '../signature.ts';

export interface Blocks {
  /** EXIF as TIFF bytes, without any prefix. */
  exif?: Uint8Array;
  /** The XMP packet. */
  xmp?: Uint8Array;
  /**
   * A PNG that also keeps metadata where it is not read: compressed XMP, XMP
   * in a `tEXt` or `zTXt` chunk, a second XMP chunk, or the "Raw profile"
   * chunks some tools write. An edit would leave the old values there.
   */
  hiddenXmp?: boolean;
  /** JPEG: the extension segments of a very large XMP packet, as they are stored. */
  extendedXmp?: Uint8Array[];
}

export const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));
export const EXIF_PREFIX = ascii('Exif\0\0');
export const XMP_PREFIX = ascii('http://ns.adobe.com/xap/1.0/\0');
export const PNG_XMP_KEYWORD = ascii('XML:com.adobe.xmp\0');
export const XMP_EXTENSION_PREFIX = ascii('http://ns.adobe.com/xmp/extension/\0');
const PNG_RAW_PROFILE = ascii('Raw profile type ');
export const PHOTOSHOP_PREFIX = ascii('Photoshop 3.0\0');
/** Longest payload of a JPEG segment (the length field is 16 bits and counts itself). */
export const JPEG_SEGMENT_MAX = 65533;

export const startsWith = (bytes: Uint8Array, prefix: Uint8Array, at = 0): boolean =>
  bytes.length >= at + prefix.length && prefix.every((b, i) => bytes[at + i] === b);
export const tagAt = (bytes: Uint8Array, at: number): string => String.fromCharCode(...bytes.subarray(at, at + 4));

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Some writers put the JPEG-style prefix in front of EXIF in other containers. */
const bareExif = (data: Uint8Array): Uint8Array =>
  startsWith(data, EXIF_PREFIX) ? data.subarray(EXIF_PREFIX.length) : data;

function readJpeg(file: Uint8Array, blocks: Blocks): void {
  for (let at = 2; at + 4 <= file.length; ) {
    if (file[at] !== 0xff) return;
    const marker = file[at + 1];
    if (marker === 0xff) {
      at++; // fill byte
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return; // image data, end of image
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      at += 2; // markers without a payload
      continue;
    }
    const length = (file[at + 2] << 8) | file[at + 3];
    if (length < 2 || at + 2 + length > file.length) return;
    if (marker === 0xe1) {
      const payload = file.subarray(at + 4, at + 2 + length);
      if (!blocks.exif && startsWith(payload, EXIF_PREFIX)) blocks.exif = payload.subarray(EXIF_PREFIX.length);
      else if (!blocks.xmp && startsWith(payload, XMP_PREFIX)) blocks.xmp = payload.subarray(XMP_PREFIX.length);
      else if (startsWith(payload, XMP_EXTENSION_PREFIX)) (blocks.extendedXmp ??= []).push(payload);
    }
    at += 2 + length;
  }
}

function readPng(file: Uint8Array, blocks: Blocks): void {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  for (let at = 8; at + 12 <= file.length; ) {
    const length = view.getUint32(at);
    if (at + 12 + length > file.length) return;
    const type = tagAt(file, at + 4);
    const data = file.subarray(at + 8, at + 8 + length);
    if (type === 'eXIf' && !blocks.exif) blocks.exif = bareExif(data);
    else if (type === 'iTXt' && !blocks.xmp && startsWith(data, PNG_XMP_KEYWORD)) {
      // keyword, 0, compression flag, compression method, language, 0, translated keyword, 0, text
      let text = PNG_XMP_KEYWORD.length + 2;
      const uncompressed = data[PNG_XMP_KEYWORD.length] === 0;
      for (let zeros = 0; zeros < 2 && text < data.length; text++) if (data[text] === 0) zeros++;
      if (uncompressed) blocks.xmp = data.subarray(text);
      else blocks.hiddenXmp = true;
    } else if (
      (type === 'iTXt' || type === 'tEXt' || type === 'zTXt') &&
      (startsWith(data, PNG_XMP_KEYWORD) || startsWith(data, PNG_RAW_PROFILE))
    ) {
      blocks.hiddenXmp = true;
    } else if (type === 'IEND') return;
    at += 12 + length;
  }
}

const damagedWebp = (): ImageRecodeError =>
  new ImageRecodeError('metadata-invalid', 'This WebP file is damaged or cut short and cannot be rewritten safely.');

/**
 * Chunks of a RIFF/WEBP file as [tag, payload].
 * @param whole refuse a file whose chunks do not add up to its length; a writer
 *   that copied only the chunks it could read would silently lose the rest
 */
export function webpChunks(file: Uint8Array, whole = false): [string, Uint8Array][] {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const chunks: [string, Uint8Array][] = [];
  for (let at = 12; at + 8 <= file.length; ) {
    const size = view.getUint32(at + 4, true);
    if (at + 8 + size > file.length) {
      if (whole) throw damagedWebp();
      break;
    }
    chunks.push([tagAt(file, at), file.subarray(at + 8, at + 8 + size)]);
    at += 8 + size + (size & 1);
  }
  return chunks;
}

/** Find EXIF and XMP in a JPEG, PNG or WebP file. Null for other formats. */
export function readBlocks(file: Uint8Array): Blocks | null {
  const format = detectFormat(file);
  if (!format) return null;
  const blocks: Blocks = {};
  if (format === 'jpeg') readJpeg(file, blocks);
  else if (format === 'png') readPng(file, blocks);
  else {
    for (const [tag, payload] of webpChunks(file)) {
      if (tag === 'EXIF' && !blocks.exif) blocks.exif = bareExif(payload);
      else if (tag === 'XMP ' && !blocks.xmp) blocks.xmp = payload;
    }
  }
  return blocks;
}

function writeJpeg(file: Uint8Array, blocks: Blocks): Uint8Array {
  // After the start marker and the JFIF header, if there is one.
  let at = 2;
  if (file[2] === 0xff && file[3] === 0xe0) at = 4 + ((file[4] << 8) | file[5]);
  const segment = (prefix: Uint8Array, data: Uint8Array): Uint8Array => {
    const length = 2 + prefix.length + data.length;
    return concat([Uint8Array.of(0xff, 0xe1, length >> 8, length & 255), prefix, data]);
  };
  const parts = [file.subarray(0, at)];
  if (blocks.exif) parts.push(segment(EXIF_PREFIX, blocks.exif));
  if (blocks.xmp) parts.push(segment(XMP_PREFIX, blocks.xmp));
  parts.push(file.subarray(at));
  return concat(parts);
}

let crcTable: Uint32Array | undefined;
export function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c;
    }
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function writePng(file: Uint8Array, blocks: Blocks): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(ascii(type), 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  // Right after the header chunk, which is always first and 13 bytes long.
  const at = 8 + 12 + 13;
  const parts = [file.subarray(0, at)];
  if (blocks.exif) parts.push(chunk('eXIf', blocks.exif));
  // Not compressed, no language tag, no translated keyword.
  if (blocks.xmp) parts.push(chunk('iTXt', concat([PNG_XMP_KEYWORD, Uint8Array.of(0, 0, 0, 0), blocks.xmp])));
  parts.push(file.subarray(at));
  return concat(parts);
}

export function writeWebp(file: Uint8Array, blocks: Blocks): Uint8Array {
  let chunks = webpChunks(file, true).filter(([tag]) => tag !== 'EXIF' && tag !== 'XMP ');
  let header: Uint8Array;
  if (chunks[0]?.[0] === 'VP8X') {
    header = new Uint8Array(chunks[0][1]);
    chunks = chunks.slice(1);
  } else {
    // A simple file: build the extended header from the bitstream's own.
    const [tag, data] = chunks[0] ?? ['', new Uint8Array(0)];
    let width: number;
    let height: number;
    let alpha = false;
    if (tag === 'VP8 ' && data.length >= 10) {
      width = ((data[7] << 8) | data[6]) & 0x3fff;
      height = ((data[9] << 8) | data[8]) & 0x3fff;
    } else if (tag === 'VP8L' && data.length >= 5) {
      const bits = data[1] | (data[2] << 8) | (data[3] << 16) | (data[4] << 24);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
      alpha = ((bits >>> 28) & 1) === 1;
    } else {
      throw damagedWebp();
    }
    header = new Uint8Array(10);
    if (alpha) header[0] = 0x10;
    header.set([(width - 1) & 255, ((width - 1) >> 8) & 255, 0, (height - 1) & 255, ((height - 1) >> 8) & 255, 0], 4);
  }
  header[0] = (header[0] & ~0x0c) | (blocks.exif ? 0x08 : 0) | (blocks.xmp ? 0x04 : 0);
  chunks.unshift(['VP8X', header]);
  if (blocks.exif) chunks.push(['EXIF', blocks.exif]);
  if (blocks.xmp) chunks.push(['XMP ', blocks.xmp]);

  const parts: Uint8Array[] = [new Uint8Array(12)];
  for (const [tag, data] of chunks) {
    const head = new Uint8Array(8);
    head.set(ascii(tag));
    new DataView(head.buffer).setUint32(4, data.length, true);
    parts.push(head, data);
    if (data.length & 1) parts.push(new Uint8Array(1));
  }
  const out = concat(parts);
  out.set(ascii('RIFF'), 0);
  new DataView(out.buffer).setUint32(4, out.length - 8, true);
  out.set(ascii('WEBP'), 8);
  return out;
}

/** Put EXIF and XMP into an encoded image that has none. */
export function writeBlocks(file: Uint8Array, format: ImageFormat, blocks: Blocks): Uint8Array {
  if (!blocks.exif && !blocks.xmp) return file;
  if (format === 'jpeg') return writeJpeg(file, blocks);
  if (format === 'png') return writePng(file, blocks);
  return writeWebp(file, blocks);
}
