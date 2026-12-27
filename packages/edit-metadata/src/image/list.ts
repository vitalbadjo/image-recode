// Every piece of metadata a file carries, one entry each: what a person may
// want to see before sharing the file. The walk over the container follows
// the one in strip.ts block by block: what `stripMetadata` removes is listed,
// what it keeps (the image, the colour profile) is not. Damaged metadata is
// listed without a value; nothing here throws on it.

import {
  EXIF_PREFIX,
  PHOTOSHOP_PREFIX,
  XMP_EXTENSION_PREFIX,
  XMP_PREFIX,
  ascii,
  concat,
  startsWith,
  tagAt,
  webpChunks,
} from './container.ts';
import { MetadataError } from './errors.ts';
import { heifFormat, heifMetadata } from './heif.ts';
import { findMpf, hasHdr, hdrIn, nestedPictures } from './mpf.ts';
import { detectFormat } from './signature.ts';
import { Tiff, type Entry } from './tiff.ts';

/** Where an entry is stored in the file. */
export type MetadataSource = 'exif' | 'xmp' | 'iptc' | 'png-text' | 'comment' | 'content-credentials' | 'other';

export interface MetadataEntry {
  source: MetadataSource;
  /** The name the format gives it: an EXIF tag, an XMP property, a PNG keyword, a chunk type. */
  name: string;
  /** The value as text; missing when it is binary or cannot be read. */
  value?: string;
  /** Bytes the value takes in the file. */
  size: number;
}

type Add = (source: MetadataSource, name: string, size: number, value?: string) => MetadataEntry;

/** Most a compressed PNG text is unpacked to, and most for all of a file's texts together. */
const INFLATE_MAX = 8 << 20;
const INFLATE_TOTAL = 32 << 20;

const JFIF = ascii('JFIF\0');
const JFXX = ascii('JFXX\0');
const MPF = ascii('MPF\0');
const JUMBF = ascii('JP');
const C2PA = ascii('c2pa');
const BOM = /^\uFEFF/;

/** The same sets as in strip.ts: chunks that carry the image or change how it is shown. */
const PNG_KEEP = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP', 'mDCV', 'cLLI',
  'bKGD', 'hIST', 'pHYs', 'sPLT', 'acTL', 'fcTL', 'fdAT',
]);
const WEBP_KEEP = new Set(['VP8X', 'VP8 ', 'VP8L', 'ALPH', 'ICCP', 'ANIM', 'ANMF']);

function latin1(bytes: Uint8Array): string {
  let text = '';
  // In pieces: one call with a long value overflows the stack.
  for (let at = 0; at < bytes.length; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return text;
}

function utf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(BOM, '');
  } catch {
    return latin1(bytes);
  }
}

/** Text with control characters other than tab and line breaks: binary data, not text. */
const binary = (text: string): boolean => [...text].some((c) => c < ' ' && c !== '\t' && c !== '\n' && c !== '\r');

/** Text up to the first NUL, without the spaces around it. */
const cut = (text: string): string => text.split('\0')[0].trim();

const includes = (bytes: Uint8Array, word: Uint8Array): boolean => {
  for (let at = bytes.indexOf(word[0]); at >= 0; at = bytes.indexOf(word[0], at + 1)) {
    if (startsWith(bytes, word, at)) return true;
  }
  return false;
};

// ---- EXIF ----------------------------------------------------------------

const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];
TYPE_SIZE[129] = 1;

/** Names of the tags in the main, Exif and thumbnail directories (Exif 3.0, plus a few common extras). */
const TAGS: Record<number, string> = {
  0x010e: 'ImageDescription', 0x010f: 'Make', 0x0110: 'Model', 0x0112: 'Orientation', 0x011a: 'XResolution',
  0x011b: 'YResolution', 0x0128: 'ResolutionUnit', 0x0131: 'Software', 0x0132: 'DateTime', 0x013b: 'Artist',
  0x013c: 'HostComputer', 0x0213: 'YCbCrPositioning', 0x02bc: 'XMP', 0x8298: 'Copyright', 0x829a: 'ExposureTime',
  0x829d: 'FNumber', 0x83bb: 'IPTC', 0x8649: 'Photoshop', 0x8769: 'ExifIFD', 0x8773: 'ICCProfile',
  0x8822: 'ExposureProgram', 0x8825: 'GPSInfo', 0x8827: 'ISO', 0x8830: 'SensitivityType', 0x9000: 'ExifVersion',
  0x9003: 'DateTimeOriginal', 0x9004: 'DateTimeDigitized', 0x9010: 'OffsetTime', 0x9011: 'OffsetTimeOriginal',
  0x9012: 'OffsetTimeDigitized', 0x9101: 'ComponentsConfiguration', 0x9201: 'ShutterSpeedValue',
  0x9202: 'ApertureValue', 0x9203: 'BrightnessValue', 0x9204: 'ExposureBiasValue', 0x9205: 'MaxApertureValue',
  0x9206: 'SubjectDistance', 0x9207: 'MeteringMode', 0x9208: 'LightSource', 0x9209: 'Flash', 0x920a: 'FocalLength',
  0x9214: 'SubjectArea', 0x927c: 'MakerNote', 0x9286: 'UserComment', 0x9290: 'SubSecTime',
  0x9291: 'SubSecTimeOriginal', 0x9292: 'SubSecTimeDigitized', 0x9c9b: 'XPTitle', 0x9c9c: 'XPComment',
  0x9c9d: 'XPAuthor', 0x9c9e: 'XPKeywords', 0x9c9f: 'XPSubject', 0xa000: 'FlashpixVersion', 0xa001: 'ColorSpace',
  0xa002: 'PixelXDimension', 0xa003: 'PixelYDimension', 0xa005: 'InteropIFD', 0xa217: 'SensingMethod',
  0xa300: 'FileSource', 0xa301: 'SceneType', 0xa401: 'CustomRendered', 0xa402: 'ExposureMode',
  0xa403: 'WhiteBalance', 0xa404: 'DigitalZoomRatio', 0xa405: 'FocalLengthIn35mmFilm', 0xa406: 'SceneCaptureType',
  0xa420: 'ImageUniqueID', 0xa430: 'CameraOwnerName', 0xa431: 'BodySerialNumber', 0xa432: 'LensSpecification',
  0xa433: 'LensMake', 0xa434: 'LensModel', 0xa435: 'LensSerialNumber', 0xa460: 'CompositeImage',
  0xc4a5: 'PrintIM', 0xc62f: 'CameraSerialNumber',
};

const GPS_TAGS: Record<number, string> = {
  0: 'GPSVersionID', 1: 'GPSLatitudeRef', 2: 'GPSLatitude', 3: 'GPSLongitudeRef', 4: 'GPSLongitude',
  5: 'GPSAltitudeRef', 6: 'GPSAltitude', 7: 'GPSTimeStamp', 8: 'GPSSatellites', 9: 'GPSStatus', 10: 'GPSMeasureMode',
  11: 'GPSDOP', 12: 'GPSSpeedRef', 13: 'GPSSpeed', 14: 'GPSTrackRef', 15: 'GPSTrack', 16: 'GPSImgDirectionRef',
  17: 'GPSImgDirection', 18: 'GPSMapDatum', 23: 'GPSDestBearingRef', 24: 'GPSDestBearing',
  27: 'GPSProcessingMethod', 28: 'GPSAreaInformation', 29: 'GPSDateStamp', 30: 'GPSDifferential',
  31: 'GPSHPositioningError',
};

const INTEROP_TAGS: Record<number, string> = { 1: 'InteropIndex', 2: 'InteropVersion' };

/** Directories that the pointer tags lead to. */
const CHILDREN: Record<number, Record<number, string>> = { 0x8769: TAGS, 0x8825: GPS_TAGS, 0xa005: INTEROP_TAGS };

/** UTF-16 text: by its byte order mark, else by where the zero bytes of ASCII letters are, else as the block says. */
function utf16(bytes: Uint8Array, little: boolean): string {
  let body = bytes;
  if (body[0] === 0xff && body[1] === 0xfe) [little, body] = [true, body.subarray(2)];
  else if (body[0] === 0xfe && body[1] === 0xff) [little, body] = [false, body.subarray(2)];
  else {
    let even = 0;
    let odd = 0;
    for (let at = 0; at < body.length; at++) {
      if (body[at]) continue;
      if (at & 1) odd++;
      else even++;
    }
    if (odd !== even) little = odd > even;
  }
  let text = '';
  for (let at = 0; at + 1 < body.length; at += 2) {
    const unit = little ? body[at] | (body[at + 1] << 8) : (body[at] << 8) | body[at + 1];
    if (!unit) break;
    text += String.fromCharCode(unit);
  }
  return text.trim();
}

/** UserComment and the GPS texts: 8 bytes naming the character code, then the text. */
function codedText(bytes: Uint8Array, little: boolean): string {
  const code = latin1(bytes.subarray(0, 8)).replace(/[\0 ]+$/, '');
  const body = bytes.subarray(8);
  return code === 'UNICODE' ? utf16(body, little) : cut(utf8(body));
}

const ratio = (n: number, d: number): string =>
  !d ? '' : n % d === 0 ? String(n / d) : n === 1 ? `1/${d}` : String(Math.round((n / d) * 1e4) / 1e4);

/** The numbers of an entry; null for other types or too many to show. */
function numbers(tiff: Tiff, entry: Entry, bytes: Uint8Array): (number | string)[] | null {
  const size = TYPE_SIZE[entry.type];
  if (!size || ![1, 3, 4, 5, 6, 8, 9, 10, 11, 12].includes(entry.type) || bytes.length / size > 64) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const list: (number | string)[] = [];
  for (let at = 0; at + size <= bytes.length; at += size) {
    const l = tiff.little;
    switch (entry.type) {
      case 1: list.push(bytes[at]); break;
      case 3: list.push(view.getUint16(at, l)); break;
      case 4: list.push(view.getUint32(at, l)); break;
      case 5: list.push(ratio(view.getUint32(at, l), view.getUint32(at + 4, l))); break;
      case 6: list.push(view.getInt8(at)); break;
      case 8: list.push(view.getInt16(at, l)); break;
      case 9: list.push(view.getInt32(at, l)); break;
      case 10: list.push(ratio(view.getInt32(at, l), view.getInt32(at + 4, l))); break;
      case 11: list.push(view.getFloat32(at, l)); break;
      default: list.push(view.getFloat64(at, l));
    }
  }
  return list;
}

/** Degrees from three rationals, negative to the south or west. */
function degrees(tiff: Tiff, entry: Entry, bytes: Uint8Array, ref: string | undefined): string | undefined {
  if (entry.type !== 5 || bytes.length !== 24) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, 24);
  let value = 0;
  for (let i = 0; i < 3; i++) {
    const d = view.getUint32(i * 8 + 4, tiff.little);
    if (!d) return undefined;
    value += view.getUint32(i * 8, tiff.little) / d / 60 ** i;
  }
  return String((ref === 'S' || ref === 'W' ? -1 : 1) * Math.round(value * 1e7) / 1e7);
}

function valueOf(tiff: Tiff, entry: Entry, names: Record<number, string>, refs: Map<number, string>): string | undefined {
  const bytes = tiff.value(entry);
  if (!bytes) return undefined;
  const { tag, type } = entry;
  const gps = names === GPS_TAGS;
  if (type === 2 || type === 129) return cut(utf8(bytes));
  if (gps && (tag === 2 || tag === 4)) return degrees(tiff, entry, bytes, refs.get(tag - 1));
  if (gps && tag === 6 && type === 5 && bytes.length === 8) {
    const metres = numbers(tiff, entry, bytes)?.[0];
    return metres === '' || metres === undefined ? undefined : refs.get(5) === '1' ? `-${metres}` : String(metres);
  }
  if (gps && tag === 7) {
    const parts = numbers(tiff, entry, bytes);
    return parts?.length === 3 && !parts.includes('') ? parts.map((p) => String(p).padStart(2, '0')).join(':') : undefined;
  }
  if (type === 7 && (tag === 0x9286 || (gps && (tag === 27 || tag === 28)))) return codedText(bytes, tiff.little);
  if (type === 1 && names === TAGS && tag >= 0x9c9b && tag <= 0x9c9f) return utf16(bytes, true);
  if (type === 7) {
    if (tag === 0x927c || bytes.length > 64) return undefined;
    const text = cut(latin1(bytes));
    return /^[\x20-\x7e]*$/.test(text) ? text : undefined;
  }
  return numbers(tiff, entry, bytes)?.join(' ');
}

function listExif(block: Uint8Array, add: Add): void {
  let tiff: Tiff | undefined;
  try {
    tiff = new Tiff(block);
  } catch {
    // listed below as one unreadable block
  }
  const root = tiff?.read(tiff.root);
  let listed = 0;
  if (tiff && root) {
    const seen = new Set<number>();
    const walk = (offset: number, names: Record<number, string>): void => {
      const directory = seen.has(offset) || seen.size > 16 ? null : tiff.read(offset);
      if (!directory) return;
      seen.add(offset);
      const refs = new Map<number, string>();
      if (names === GPS_TAGS) {
        for (const entry of directory.entries) {
          const bytes = entry.tag & 1 && entry.tag < 6 ? tiff.value(entry) : null;
          if (bytes) refs.set(entry.tag, entry.tag === 5 ? String(bytes[0]) : cut(latin1(bytes)));
        }
      }
      for (const entry of directory.entries) {
        const size = (TYPE_SIZE[entry.type] ?? 0) * entry.count;
        const name = names[entry.tag] ?? `Tag 0x${entry.tag.toString(16).padStart(4, '0')}`;
        const child = names !== GPS_TAGS && names !== INTEROP_TAGS ? CHILDREN[entry.tag] : undefined;
        const pointer = child && tiff.value(entry);
        const offset = pointer?.length === 4 ? new DataView(pointer.buffer, pointer.byteOffset, 4).getUint32(0, tiff.little) : 0;
        if (child && tiff.read(offset)) {
          walk(offset, child);
          continue;
        }
        add('exif', name, size, child ? undefined : valueOf(tiff, entry, names, refs));
        listed++;
      }
    };
    walk(tiff.root, TAGS);
    // The second directory of the main chain describes the thumbnail.
    const thumbnail = root.next ? tiff.read(root.next) : null;
    if (thumbnail && !seen.has(thumbnail.offset)) {
      seen.add(thumbnail.offset);
      // JPEGInterchangeFormatLength, or StripByteCounts of an uncompressed one.
      const length = thumbnail.entries.find((e) => e.tag === 0x0202 || e.tag === 0x0117);
      const bytes = length && tiff.value(length);
      const sizes = length && bytes && (length.type === 3 || length.type === 4) ? numbers(tiff, length, bytes) : null;
      add('exif', 'Thumbnail', sizes ? sizes.reduce<number>((sum, n) => sum + Number(n), 0) : 0);
      listed++;
    }
  }
  if (!listed) add('exif', 'EXIF', block.length);
}

// ---- XMP -----------------------------------------------------------------

const ENTITY = /&(?:#(\d+)|#x([\da-fA-F]+)|(amp|lt|gt|quot|apos));/g;
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (text: string): string =>
  text.replace(ENTITY, (whole, decimal?: string, hex?: string, name?: string) => {
    if (name) return NAMED[name];
    const code = decimal ? Number(decimal) : parseInt(hex ?? '', 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
/**
 * One XML token at a time. Attribute values cannot hold '<' in XML, and an
 * unclosed comment, instruction or CDATA section runs to the end: so a
 * hostile packet costs time in proportion to its length, not to its square.
 */
const TOKEN =
  /<!--[\s\S]*?(?:-->|$)|<\?[\s\S]*?(?:\?>|$)|<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)|<![^>]*>?|<(\/?)([\w.:-]+)((?:\s+[\w.:-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)|</g;
const ATTRIBUTE = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
/** Attributes that are part of the syntax, not values. */
const SYNTAX = /^(?:xmlns(?::|$)|xml:|rdf:(?:about|parseType|nodeID|ID|datatype)$|x:xmptk$)/;
const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** The properties of an XMP packet: attributes and child elements of each top-level description. */
/**
 * @param hdr a JPEG: stripMetadata keeps the properties of an HDR gain map there, so they are not listed
 */
function listXmp(xml: string, size: number, add: Add, hdr = false): void {
  const kept = hdr && hasHdr(xml) ? new RegExp(`^${hdrIn(xml)}:`) : null;
  const stack: string[] = [];
  let top = -1;
  let property: { name: string; depth: number; start: number; parts: string[] } | null = null;
  let listed = 0;
  const finish = (end: number): void => {
    if (!property) return;
    if (kept?.test(property.name)) {
      listed++;
      property = null;
      return;
    }
    add('xmp', property.name, byteLength(xml.slice(property.start, end)), property.parts.join(', '));
    listed++;
    property = null;
  };
  for (const match of xml.matchAll(TOKEN)) {
    const [whole, cdata, closing, name, attributes, empty, text] = match;
    const at = match.index;
    if (text !== undefined || cdata !== undefined) {
      const value = unescape(text ?? cdata ?? '').trim();
      if (property && value) property.parts.push(value);
      continue;
    }
    if (!name) continue;
    if (closing) {
      const index = stack.lastIndexOf(name);
      if (index >= 0) stack.length = index;
      if (property && stack.length <= property.depth) finish(at + whole.length);
      if (top > stack.length) top = -1;
      continue;
    }
    const values: [string, string, string][] = [];
    for (const [pair, key, double, single] of (attributes ?? '').matchAll(ATTRIBUTE)) {
      if (!SYNTAX.test(key)) values.push([key, unescape(double ?? single ?? ''), pair]);
    }
    if (property) {
      for (const [, value] of values) if (value) property.parts.push(value);
    } else if (name === 'rdf:Description' && stack[stack.length - 1] === 'rdf:RDF') {
      top = empty ? -1 : stack.length + 1;
      for (const [key, value, pair] of values) {
        if (!kept?.test(key)) add('xmp', key, byteLength(pair), value);
        listed++;
      }
    } else if (top >= 0 && stack.length === top) {
      property = { name, depth: stack.length, start: at, parts: values.map(([, value]) => value).filter(Boolean) };
      if (empty) finish(at + whole.length);
    }
    if (!empty) stack.push(name);
  }
  finish(xml.length);
  if (!listed) add('xmp', 'XMP', size);
}

// ---- IPTC and the Photoshop block ----------------------------------------

const IPTC: Record<number, string> = {
  0: 'RecordVersion', 5: 'ObjectName', 7: 'EditStatus', 10: 'Urgency', 12: 'SubjectReference', 15: 'Category',
  20: 'SupplementalCategories', 22: 'FixtureIdentifier', 25: 'Keywords', 26: 'ContentLocationCode',
  27: 'ContentLocationName', 30: 'ReleaseDate', 35: 'ReleaseTime', 37: 'ExpirationDate', 40: 'SpecialInstructions',
  55: 'DateCreated', 60: 'TimeCreated', 62: 'DigitalCreationDate', 63: 'DigitalCreationTime',
  65: 'OriginatingProgram', 70: 'ProgramVersion', 80: 'By-line', 85: 'By-lineTitle', 90: 'City', 92: 'Sub-location',
  95: 'Province-State', 100: 'Country-PrimaryLocationCode', 101: 'Country-PrimaryLocationName',
  103: 'OriginalTransmissionReference', 105: 'Headline', 110: 'Credit', 115: 'Source', 116: 'CopyrightNotice',
  118: 'Contact', 120: 'Caption-Abstract', 122: 'Writer-Editor',
};

/** IPTC data sets: 0x1C, record, data set, 16-bit length, value. */
function listIptc(record: Uint8Array, add: Add): number {
  let listed = 0;
  for (let at = 0; at + 5 <= record.length && record[at] === 0x1c; ) {
    const length = (record[at + 3] << 8) | record[at + 4];
    if (length & 0x8000 || at + 5 + length > record.length) break;
    const [number, set] = [record[at + 1], record[at + 2]];
    const value = record.subarray(at + 5, at + 5 + length);
    const name = number === 2 ? (IPTC[set] ?? `IPTC 2:${set}`) : `IPTC ${number}:${set}`;
    const text = number === 2 && set === 0 && length === 2 ? String((value[0] << 8) | value[1]) : cut(utf8(value));
    add('iptc', name, length, binary(text) ? undefined : text);
    listed++;
    at += 5 + length;
  }
  return listed;
}

/** Photoshop image resources: "8BIM", id, padded name, size, data padded to even. */
function listPhotoshop(payload: Uint8Array, add: Add): void {
  let listed = 0;
  for (let at = 0; at + 12 <= payload.length && tagAt(payload, at) === '8BIM'; ) {
    const id = (payload[at + 4] << 8) | payload[at + 5];
    const nameEnd = at + 6 + ((payload[at + 6] + 2) & ~1);
    if (nameEnd + 4 > payload.length) break;
    const size = new DataView(payload.buffer, payload.byteOffset + nameEnd, 4).getUint32(0);
    const data = payload.subarray(nameEnd + 4, nameEnd + 4 + size);
    if (data.length < size) break;
    if (id === 0x0424) listXmp(utf8(data), size, add);
    else if (!(id === 0x0404 && listIptc(data, add))) {
      const name = id === 0x0409 || id === 0x040c ? 'Photoshop thumbnail' : `Photoshop 0x${id.toString(16).padStart(4, '0')}`;
      add(id === 0x0404 ? 'iptc' : 'other', name, size);
    }
    listed++;
    at = nameEnd + 4 + size + (size & 1);
  }
  if (!listed) add('iptc', 'Photoshop', payload.length);
}

// ---- JPEG ----------------------------------------------------------------

function listJpeg(file: Uint8Array, add: Add): void {
  let extended: MetadataEntry | undefined;
  let jumbf: MetadataEntry | undefined;
  let signed = false;
  const segment = (marker: number, payload: Uint8Array): void => {
    const size = payload.length;
    if (marker === 0xe1 && startsWith(payload, EXIF_PREFIX)) listExif(payload.subarray(EXIF_PREFIX.length), add);
    else if (marker === 0xe1 && startsWith(payload, XMP_PREFIX)) listXmp(utf8(payload.subarray(XMP_PREFIX.length)), size, add, true);
    else if (marker === 0xe1 && startsWith(payload, XMP_EXTENSION_PREFIX)) {
      if (extended) extended.size += size;
      else extended = add('xmp', 'Extended XMP', size);
    } else if (marker === 0xed && startsWith(payload, PHOTOSHOP_PREFIX)) listPhotoshop(payload.subarray(PHOTOSHOP_PREFIX.length), add);
    else if (marker === 0xeb && startsWith(payload, JUMBF)) {
      signed ||= includes(payload, C2PA);
      if (jumbf) jumbf.size += size;
      else jumbf = add('other', 'JUMBF', size);
    } else if (marker === 0xfe) add('comment', 'Comment', size, cut(utf8(payload)));
    else if (marker === 0xe0 && startsWith(payload, JFXX)) add('other', 'JFIF thumbnail', size);
    else {
      const id = latin1(payload.subarray(0, 32)).split('\0')[0];
      add('other', `APP${marker - 0xe0}` + (/^[\x20-\x7e]{2,}$/.test(id) ? ` ${id.trim()}` : ''), size);
    }
  };
  // In a file with a multi-picture index, stripMetadata blanks segments
  // instead of removing them; one that is blank already does not change.
  let afterMpf = false;
  const blank = (marker: number, payload: Uint8Array): boolean => afterMpf && marker === 0xfe && payload.every((b) => !b);

  let at = 2;
  while (at + 4 <= file.length && file[at] === 0xff) {
    const marker = file[at + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const bare = marker === 0xff || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01;
    const length = bare ? 0 : (file[at + 2] << 8) | file[at + 3];
    const end = marker === 0xff ? at + 1 : at + 2 + length;
    if (!bare && (length < 2 || end > file.length)) break;
    const payload = file.subarray(at + 4, end);
    const isApp = marker >= 0xe0 && marker <= 0xef;
    const keep = !(isApp || marker === 0xfe) || marker === 0xe2 || marker === 0xee || (marker === 0xe0 && startsWith(payload, JFIF));
    if (keep) afterMpf ||= marker === 0xe2 && startsWith(payload, MPF);
    else if (!blank(marker, payload)) segment(marker, payload);
    at = end;
  }

  // From the first scan to the end marker: segments between the scans and
  // what follows the end. stripMetadata removes them only when it can walk
  // the file to its end marker, so they are listed only then.
  const later: [number, Uint8Array][] = [];
  scans: while (at + 1 < file.length && file[at] === 0xff) {
    const marker = file[at + 1];
    if (marker === 0xd9) {
      for (const [m, payload] of later) segment(m, payload);
      if (!afterMpf && at + 2 < file.length) add('other', 'Data after the image', file.length - at - 2);
      // The pictures after the first, found through the index.
      if (afterMpf) {
        const mpf = findMpf(file);
        try {
          for (const [start, end] of nestedPictures(file, mpf)) listNested(file, start, end, segment);
        } catch {
          // stripMetadata refuses this file: say so, so that it never looks clean.
          add('other', 'Damaged multi-picture index', ((file[mpf - 2] << 8) | file[mpf - 1]) - 2);
        }
      }
      break;
    }
    if (marker === 0xff) {
      at++;
      continue;
    }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      at += 2;
      continue;
    }
    if (at + 4 > file.length) break;
    const length = (file[at + 2] << 8) | file[at + 3];
    let end = at + 2 + length;
    if (length < 2 || end > file.length) break;
    if (marker === 0xda) {
      for (;;) {
        end = file.indexOf(0xff, end);
        if (end < 0 || end + 1 >= file.length) break scans;
        const next = file[end + 1];
        if (next !== 0 && next !== 0xff && !(next >= 0xd0 && next <= 0xd7)) break;
        end += next === 0xff ? 1 : 2;
      }
    } else if (((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) && marker !== 0xe2 && marker !== 0xee) {
      const payload = file.subarray(at + 4, end);
      if (!blank(marker, payload)) later.push([marker, payload]);
    }
    at = end;
  }
  if (jumbf && signed) Object.assign(jumbf, { source: 'content-credentials', name: 'Content Credentials' } as const);
}

/** The segments of a picture after the first that stripMetadata empties, as `segment` lists them. */
function listNested(file: Uint8Array, start: number, end: number, segment: (marker: number, payload: Uint8Array) => void): void {
  for (let at = start + 2; at + 4 <= end && file[at] === 0xff; ) {
    const marker = file[at + 1];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0xff || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      at += marker === 0xff ? 1 : 2;
      continue;
    }
    const next = at + 2 + ((file[at + 2] << 8) | file[at + 3]);
    if (next > end) break;
    const payload = file.subarray(at + 4, next);
    const app = marker >= 0xe0 && marker <= 0xef;
    const kept = marker === 0xe2 || marker === 0xee || (marker === 0xe0 && startsWith(payload, JFIF));
    if ((app || marker === 0xfe) && !kept && !(marker === 0xfe && payload.every((b) => !b))) segment(marker, payload);
    at = next;
  }
}

// ---- PNG -----------------------------------------------------------------

/** Unpack zlib data, or undefined when it is damaged, too large, or the runtime cannot. */
async function inflate(data: Uint8Array, budget: { left: number }): Promise<Uint8Array | undefined> {
  const limit = Math.min(INFLATE_MAX, budget.left);
  if (typeof DecompressionStream !== 'function' || limit <= 0) return undefined;
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    const reader = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return concat(parts);
      total += value.length;
      budget.left -= value.length;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      parts.push(value);
    }
  } catch {
    return undefined;
  }
}

/** "Raw profile type …" texts that ImageMagick writes: a line with the kind, the length, then hex. */
function listRawProfile(keyword: string, text: string, size: number, add: Add): void {
  const parts = /^\s*\S*\s+(\d+)\s+([\da-fA-F\s]*)$/.exec(text);
  const hex = parts?.[2].replace(/\s+/g, '') ?? '';
  const length = Number(parts?.[1]);
  const kind = keyword.slice('Raw profile type '.length).toLowerCase();
  if (!parts || hex.length < length * 2 || !['exif', 'xmp', 'iptc', '8bim'].includes(kind)) {
    add('png-text', keyword, size);
    return;
  }
  const bytes = Uint8Array.from({ length }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
  if (kind === 'exif') listExif(startsWith(bytes, EXIF_PREFIX) ? bytes.subarray(EXIF_PREFIX.length) : bytes, add);
  else if (kind === 'xmp') listXmp(utf8(bytes), size, add);
  else if (bytes[0] !== 0x1c) listPhotoshop(bytes, add);
  else if (!listIptc(bytes, add)) add('iptc', keyword, size);
}

async function listPng(file: Uint8Array, add: Add): Promise<void> {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const budget = { left: INFLATE_TOTAL };
  for (let at = 8; at + 12 <= file.length; ) {
    const length = view.getUint32(at);
    const end = at + 12 + length;
    if (end > file.length) return;
    const type = tagAt(file, at + 4);
    const data = file.subarray(at + 8, at + 8 + length);
    at = end;
    if (type === 'IEND') {
      // stripMetadata cuts what a tool has appended after the picture.
      if (at < file.length) add('other', 'Data after the image', file.length - at);
      return;
    }
    if (PNG_KEEP.has(type)) continue;
    if (type === 'eXIf') listExif(startsWith(data, EXIF_PREFIX) ? data.subarray(EXIF_PREFIX.length) : data, add);
    else if (type === 'caBX') add('content-credentials', 'Content Credentials', length);
    else if (type === 'tIME' && length === 7) {
      const two = (n: number): string => String(n).padStart(2, '0');
      add('other', 'tIME', length, `${(data[0] << 8) | data[1]}-${two(data[2])}-${two(data[3])}T${two(data[4])}:${two(data[5])}:${two(data[6])}Z`);
    } else if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      // keyword, 0, then for zTXt: method, data; for iTXt: flag, method, language, 0, translated keyword, 0, text
      const zero = data.indexOf(0);
      const keyword = latin1(data.subarray(0, zero < 0 ? data.length : zero));
      let text: string | undefined;
      if (zero >= 0 && type === 'tEXt') text = latin1(data.subarray(zero + 1));
      else if (zero >= 0 && type === 'zTXt') {
        const unpacked = await inflate(data.subarray(zero + 2), budget);
        text = unpacked && latin1(unpacked);
      } else if (zero >= 0) {
        const language = data.indexOf(0, zero + 3);
        const translated = language < 0 ? -1 : data.indexOf(0, language + 1);
        if (translated >= 0) {
          const body = data.subarray(translated + 1);
          const unpacked = data[zero + 1] ? await inflate(body, budget) : body;
          text = unpacked && utf8(unpacked);
        }
      }
      if (keyword === 'XML:com.adobe.xmp') {
        if (text === undefined) add('xmp', 'XMP', length);
        else listXmp(text, length, add);
      } else if (text !== undefined && keyword.startsWith('Raw profile type ')) listRawProfile(keyword, text, length, add);
      else add('png-text', keyword || type, length, text);
    } else add('other', type, length);
  }
}

// ---- WebP ----------------------------------------------------------------

function listWebp(file: Uint8Array, add: Add): void {
  let chunks: [string, Uint8Array][];
  let whole = true;
  try {
    chunks = webpChunks(file, true);
  } catch {
    // stripMetadata refuses such a file; still show what can be read.
    chunks = webpChunks(file);
    whole = false;
  }
  let end = 12;
  for (const [, data] of chunks) end += 8 + data.length + (data.length & 1);
  // A chunk cut short at the end of a damaged file: what is there of it.
  if (!whole && end + 8 <= file.length) chunks.push([tagAt(file, end), file.subarray(end + 8)]);
  for (const [tag, data] of chunks) {
    if (WEBP_KEEP.has(tag)) continue;
    if (tag === 'EXIF') listExif(startsWith(data, EXIF_PREFIX) ? data.subarray(EXIF_PREFIX.length) : data, add);
    else if (tag === 'XMP ') listXmp(utf8(data), data.length, add);
    else if (tag === 'C2PA') add('content-credentials', 'Content Credentials', data.length);
    else add('other', tag, data.length);
  }
  if (whole && end < file.length) add('other', 'Data after the image', file.length - end);
}

// ---- HEIC and AVIF -------------------------------------------------------

/** What stripHeif removes: EXIF and XMP items (not the XMP of an auxiliary picture), then boxes at the top that become free. */
function listHeif(file: Uint8Array, add: Add): void {
  const { items, boxes } = heifMetadata(file);
  for (const [, type, data] of items) {
    if (type === 'xmp') {
      listXmp(utf8(data), data.length, add);
      continue;
    }
    const skip = data.length >= 4 ? 4 + data[0] * 2 ** 24 + ((data[1] << 16) | (data[2] << 8) | data[3]) : Infinity;
    if (skip <= data.length) listExif(data.subarray(skip), add);
    else add('exif', 'EXIF', data.length);
  }
  for (const [name, c2pa, size] of boxes) {
    if (c2pa) add('content-credentials', 'Content Credentials', size);
    else add('other', name, size);
  }
}

/** Every piece of metadata in a JPEG, PNG, WebP, HEIC or AVIF file, in the order it is stored. */
export async function listEntries(file: Uint8Array): Promise<MetadataEntry[]> {
  const format = detectFormat(file) ?? heifFormat(file);
  if (!format) throw new MetadataError('unsupported-format', 'Metadata can be listed in JPEG, PNG, WebP, HEIC and AVIF files only.');
  const entries: MetadataEntry[] = [];
  const add: Add = (source, name, size, value) => {
    const entry: MetadataEntry = value === undefined ? { source, name, size } : { source, name, value, size };
    entries.push(entry);
    return entry;
  };
  if (format === 'jpeg') listJpeg(file, add);
  else if (format === 'png') await listPng(file, add);
  else if (format === 'webp') listWebp(file, add);
  else listHeif(file, add);
  return entries;
}
