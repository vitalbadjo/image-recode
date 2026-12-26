// Small files built by hand for the tests: the containers are real, the
// picture data is a stand-in that this library never looks into.

import { crc32 } from 'node:zlib';

export const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));
export const concat = (...parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts));
export const has = (bytes: Uint8Array, text: string): boolean => Buffer.from(bytes).includes(text);
const be32 = (n: number): Uint8Array => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const le32 = (n: number): Uint8Array => Uint8Array.of(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24);

export const segment = (marker: number, data: Uint8Array): Uint8Array =>
  concat(Uint8Array.of(0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255), data);

/** The scan of the JPEG: what an edit has to copy byte for byte. */
export const JPEG_SCAN = concat(segment(0xda, new Uint8Array(10)), Uint8Array.of(1, 2, 3, 0xff, 0, 4, 5, 6, 7), Uint8Array.of(0xff, 0xd9));

export const jpeg = (...segments: Uint8Array[]): Uint8Array =>
  concat(Uint8Array.of(0xff, 0xd8), segment(0xe0, ascii('JFIF\0\x01\x02\0\0\x01\0\x01\0\0')), ...segments, segment(0xdb, new Uint8Array(65)), JPEG_SCAN);

export const chunk = (type: string, data: Uint8Array): Uint8Array => {
  const body = concat(ascii(type), data);
  return concat(be32(data.length), body, be32(crc32(body)));
};

export const PNG_DATA = chunk('IDAT', Uint8Array.of(0x78, 0x9c, 0x63, 0x60, 0, 0, 0, 2, 0, 1));

export const png = (...chunks: Uint8Array[]): Uint8Array =>
  concat(
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk('IHDR', Uint8Array.of(0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0)),
    ...chunks,
    PNG_DATA,
    chunk('IEND', new Uint8Array(0)),
  );

const riffChunk = (tag: string, data: Uint8Array): Uint8Array =>
  concat(ascii(tag), le32(data.length), data, new Uint8Array(data.length & 1));

/** A 'VP8 ' chunk with a frame header that says 16x16; the rest is filler. */
export const WEBP_DATA = riffChunk('VP8 ', Uint8Array.of(0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, 16, 0, 16, 0, 9, 8, 7, 6, 5, 4));

export const webp = (...chunks: [string, Uint8Array][]): Uint8Array => {
  const body = concat(ascii('WEBP'), WEBP_DATA, ...chunks.map(([tag, data]) => riffChunk(tag, data)));
  return concat(ascii('RIFF'), le32(body.length), body);
};

/** The start of a Content Credentials record as it is stored in a JPEG: a JUMBF box in APP11. */
export const jpegCredentials = (): Uint8Array =>
  segment(
    0xeb,
    concat(
      ascii('JP'),
      Uint8Array.of(0, 1, 0, 0, 0, 1),
      be32(64),
      ascii('jumb'),
      be32(34),
      ascii('jumd'),
      ascii('c2pa'),
      Uint8Array.of(0x00, 0x11, 0x00, 0x10, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71, 3),
      ascii('c2pa\0'),
      new Uint8Array(20),
    ),
  );

export const gif = (): Uint8Array => ascii('GIF89a\x01\0\x01\0\0\0\0;');

export const file = (bytes: Uint8Array, name: string, type = ''): File => new File([bytes as Uint8Array<ArrayBuffer>], name, { type });
export const bytesOf = async (blob: Blob): Promise<Uint8Array> => new Uint8Array(await blob.arrayBuffer());
