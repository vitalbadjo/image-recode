// Content Credentials (C2PA): a signed record of where a picture comes from.
// The signature covers the bytes of the file, so any edit of the metadata
// makes it invalid. This only finds the record; it is not read or checked.
// Where it is stored: C2PA specification, "Embedding manifests into assets".
// JPEG: JUMBF boxes in APP11 segments. PNG: a 'caBX' chunk. WebP: a 'C2PA' chunk.

import { ascii, startsWith, tagAt, webpChunks } from './container.ts';
import type { ImageFormat } from './signature.ts';

const JUMBF_SEGMENT = ascii('JP');
const JUMBF_BOX = ascii('jumb');
const C2PA_LABEL = ascii('c2pa');

const includes = (bytes: Uint8Array, word: Uint8Array): boolean => {
  for (let at = bytes.indexOf(word[0]); at >= 0; at = bytes.indexOf(word[0], at + 1)) {
    if (startsWith(bytes, word, at)) return true;
  }
  return false;
};

function inJpeg(file: Uint8Array): boolean {
  for (let at = 2; at + 4 <= file.length; ) {
    if (file[at] !== 0xff) return false;
    const marker = file[at + 1];
    if (marker === 0xff) {
      at++; // fill byte
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return false; // image data, end of image
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      at += 2; // markers without a payload
      continue;
    }
    const length = (file[at + 2] << 8) | file[at + 3];
    if (length < 2 || at + 2 + length > file.length) return false;
    if (marker === 0xeb) {
      const payload = file.subarray(at + 4, at + 2 + length);
      if (startsWith(payload, JUMBF_SEGMENT) && includes(payload, JUMBF_BOX) && includes(payload, C2PA_LABEL)) return true;
    }
    at += 2 + length;
  }
  return false;
}

function inPng(file: Uint8Array): boolean {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  for (let at = 8; at + 12 <= file.length; ) {
    const length = view.getUint32(at);
    if (at + 12 + length > file.length) return false;
    const type = tagAt(file, at + 4);
    if (type === 'caBX') return true;
    if (type === 'IEND') return false;
    at += 12 + length;
  }
  return false;
}

/** Whether the file carries Content Credentials. */
export function hasContentCredentials(file: Uint8Array, format: ImageFormat): boolean {
  if (format === 'jpeg') return inJpeg(file);
  if (format === 'png') return inPng(file);
  return webpChunks(file).some(([tag]) => tag === 'C2PA');
}
