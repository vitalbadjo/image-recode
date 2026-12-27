// JPEG files with more pictures after the first one, found through the
// multi-picture index (CIPA DC-007, an APP2 segment that starts with "MPF").
// HDR photos keep their gain map there, some cameras a second view or a
// preview. Each of those pictures has segments of its own, with EXIF, XMP and
// comments, and the index counts bytes to them: nothing may move, so what is
// removed becomes an empty comment of the same length.
//
// What makes a photo HDR stays: the XMP properties of the gain map (Adobe's
// `hdrgm`, Apple's `HDRGainMap` with its `apdi` description of the picture),
// in the first picture and in the others, and
// the APP2 segments, where the ISO 21496-1 gain map data is kept.

import { XMP_PREFIX, startsWith } from './container.ts';
import { MetadataError } from './errors.ts';
import { prefixes } from './xmp.ts';

const MPF = Uint8Array.of(0x4d, 0x50, 0x46, 0);
const JFIF = Uint8Array.of(0x4a, 0x46, 0x49, 0x46, 0);
const ADOBE_HDR = 'http://ns.adobe.com/hdr-gain-map/1.0/';
const APPLE_HDR = 'http://ns.apple.com/HDRGainMap/1.0/';
/** Apple's description of an auxiliary picture: without it Apple's own reader does not take the gain map for one. */
const APPLE_PIXELS = 'http://ns.apple.com/pixeldatainfo/1.0/';
const KEPT = [ADOBE_HDR, APPLE_HDR, APPLE_PIXELS];

const damaged = (): MetadataError =>
  new MetadataError('damaged', 'The multi-picture index of this JPEG is damaged: the pictures after the first cannot be found, so their metadata cannot be removed.');

/** Where the payload of the MPF segment of the first picture begins, or -1 when it has none. */
export function findMpf(file: Uint8Array): number {
  for (let at = 2; at + 4 <= file.length && file[at] === 0xff; ) {
    const marker = file[at + 1];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0xff || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      at += marker === 0xff ? 1 : 2;
      continue;
    }
    const end = at + 2 + ((file[at + 2] << 8) | file[at + 3]);
    if (end > file.length) break;
    if (marker === 0xe2 && startsWith(file, MPF, at + 4)) return at + 4;
    at = end;
  }
  return -1;
}

/**
 * The pictures after the first, as [start, end], from the index whose payload begins at `mpf`.
 * @throws MetadataError 'damaged' when the index or an address in it is wrong
 */
export function nestedPictures(file: Uint8Array, mpf: number): [number, number][] {
  const limit = mpf - 2 + ((file[mpf - 2] << 8) | file[mpf - 1]);
  const base = mpf + 4;
  const little = file[base] === 0x49 && file[base + 1] === 0x49;
  if (!little && !(file[base] === 0x4d && file[base + 1] === 0x4d)) throw damaged();
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const read = (at: number, size: 2 | 4): number => {
    if (at < base || at + size > limit) throw damaged();
    return size === 2 ? view.getUint16(at, little) : view.getUint32(at, little);
  };
  const ifd = base + read(base + 4, 4);
  const pictures: [number, number][] = [];
  for (let count = read(ifd, 2), entry = ifd + 2; count > 0; count--, entry += 12) {
    if (read(entry, 2) !== 0xb002) continue;
    const length = read(entry + 4, 4);
    if (length % 16) throw damaged();
    const list = base + read(entry + 8, 4);
    for (let i = 0; i < length / 16; i++) {
      const size = read(list + 16 * i + 4, 4);
      const offset = read(list + 16 * i + 8, 4);
      if (!offset) continue; // the first picture
      const start = base + offset;
      const end = start + size;
      if (start < limit || end > file.length || file[start] !== 0xff || file[start + 1] !== 0xd8) throw damaged();
      pictures.push([start, end]);
    }
  }
  return pictures;
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** The prefixes of the namespaces kept in an HDR packet, as a regex source. */
export const hdrIn = (xml: string): string =>
  `(?:${prefixes(xml, 'hdrgm', ADOBE_HDR)}|${prefixes(xml, 'HDRGainMap', APPLE_HDR)}|${prefixes(xml, 'apdi', APPLE_PIXELS)})`;

/** Whether the packet says how to use a gain map. */
export const hasHdr = (xml: string): boolean => xml.includes(ADOBE_HDR) || xml.includes(APPLE_HDR);

/**
 * The packet with nothing but the gain-map properties, padded with spaces to
 * the same length; null when it has none, or when they would not fit.
 */
export function hdrOnly(packet: Uint8Array): Uint8Array | null {
  const xml = decoder.decode(packet);
  if (!hasHdr(xml)) return null;
  const name = `${hdrIn(xml)}:[\\w.-]+`;
  const declarations = [...xml.matchAll(/\sxmlns:([\w.-]+)\s*=\s*("[^"]*"|'[^']*')/g)]
    .filter(([, , address]) => KEPT.includes(address.slice(1, -1)))
    .map(([whole]) => whole.trim());
  const attributes = [...xml.matchAll(new RegExp(`\\s(${name})\\s*=\\s*("[^"]*"|'[^']*')`, 'g'))].map(([, key, value]) => `${key}=${value}`);
  const elements = [...xml.matchAll(new RegExp(`<(${name})(?:\\s[^>]*)?(?:/>|>[\\s\\S]*?</\\1\\s*>)`, 'g'))].map(([whole]) => whole);
  const text =
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    `<rdf:Description rdf:about="" ${[...new Set(declarations), ...attributes].join(' ')}>${elements.join('')}</rdf:Description>` +
    '</rdf:RDF></x:xmpmeta>';
  const out = encoder.encode(text);
  if (out.length > packet.length) return null;
  const padded = new Uint8Array(packet.length).fill(0x20);
  padded.set(out);
  return padded;
}

/** Turn the segment at `at` into an empty comment of the same length. */
export const blank = (file: Uint8Array, at: number, end: number): void => {
  file[at + 1] = 0xfe;
  file.fill(0, at + 4, end);
};

/**
 * Call `visit` for each segment of the pictures after the first, with where it
 * starts, its marker, where its payload starts and where it ends.
 */
export function eachNested(file: Uint8Array, visit: (at: number, marker: number, payload: number, next: number) => void): void {
  const mpf = findMpf(file);
  if (mpf < 0) return;
  for (const [start, end] of nestedPictures(file, mpf)) {
    for (let at = start + 2; at + 4 <= end && file[at] === 0xff; ) {
      const marker = file[at + 1];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0xff || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        at += marker === 0xff ? 1 : 2;
        continue;
      }
      const next = at + 2 + ((file[at + 2] << 8) | file[at + 3]);
      if (next > end) break;
      visit(at, marker, at + 4, next);
      at = next;
    }
  }
}

/** Remove, in place, what stripMetadata removes from the pictures after the first. */
export function stripNested(file: Uint8Array): void {
  eachNested(file, (at, marker, payload, next) => {
    const app = marker >= 0xe0 && marker <= 0xef;
    const kept = marker === 0xe2 || marker === 0xee || (marker === 0xe0 && startsWith(file, JFIF, payload));
    if (!(app || marker === 0xfe) || kept) return;
    const hdr = marker === 0xe1 && startsWith(file, XMP_PREFIX, payload) ? hdrOnly(file.subarray(payload + XMP_PREFIX.length, next)) : null;
    if (hdr) file.set(hdr, payload + XMP_PREFIX.length);
    else if (!(marker === 0xfe && file.subarray(payload, next).every((b) => !b))) blank(file, at, next);
  });
}
