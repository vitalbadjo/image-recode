// The editable fields and where EXIF keeps them.

import { MetadataError, type MetadataErrorCode } from './errors.ts';
import type { GeoLocation, MetadataEdit, MetadataValues, Orientation } from './types.ts';
import { Tiff, type Directory, type Entry } from './tiff.ts';

const TAG_DESCRIPTION = 0x010e;
const TAG_ORIENTATION = 0x0112;
const TAG_ARTIST = 0x013b;
const TAG_COPYRIGHT = 0x8298;
const TAG_EXIF_IFD = 0x8769;
const TAG_GPS_IFD = 0x8825;
const TAG_DATE_ORIGINAL = 0x9003;
const TAG_OFFSET_ORIGINAL = 0x9011;
const TAG_SUBSEC_ORIGINAL = 0x9291;
const TAG_MAKER_NOTE = 0x927c;

const ASCII = 2;
const BYTE = 1;
const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;

const TEXT_TAGS: [keyof MetadataValues & ('author' | 'description' | 'copyright'), number][] = [
  ['author', TAG_ARTIST],
  ['description', TAG_DESCRIPTION],
  ['copyright', TAG_COPYRIGHT],
];

export const DATE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})?$/;

const bad = (message: string, code: MetadataErrorCode = 'invalid-value'): MetadataError => new MetadataError(code, message);

/** Check an edit and return it with only the keys that were given. */
export function checkEdit(edit: MetadataEdit): MetadataEdit {
  if (!edit || typeof edit !== 'object') throw bad('The metadata edit must be an object.');
  const known = ['author', 'description', 'copyright', 'takenAt', 'location', 'orientation'];
  for (const key of Object.keys(edit)) {
    if (!known.includes(key)) throw bad(`Unknown metadata field: ${key}.`, 'unsupported-field');
  }
  const out: MetadataEdit = {};
  for (const [key] of TEXT_TAGS) {
    const value = edit[key];
    if (value === undefined) continue;
    if (value !== null && (typeof value !== 'string' || !value.trim() || value.includes('\0'))) {
      throw bad(`\`${key}\` must be a non-empty string, or null to remove it.`);
    }
    out[key] = value;
  }
  if (edit.takenAt !== undefined) {
    if (edit.takenAt !== null && !(typeof edit.takenAt === 'string' && DATE.test(edit.takenAt))) {
      throw bad('`takenAt` must look like 2024-05-06T07:08:09+02:00 (the offset is optional), or be null.');
    }
    out.takenAt = edit.takenAt;
  }
  if (edit.location !== undefined) {
    const place = edit.location;
    if (place !== null) {
      const inRange = (v: unknown, limit: number): boolean => typeof v === 'number' && Math.abs(v) <= limit;
      if (
        typeof place !== 'object' ||
        !inRange(place.latitude, 90) ||
        !inRange(place.longitude, 180) ||
        (place.altitude !== undefined && !Number.isFinite(place.altitude))
      ) {
        throw bad('`location` needs latitude -90..90 and longitude -180..180 (and an optional altitude), or null.');
      }
    }
    out.location = place;
  }
  if (edit.orientation !== undefined) {
    const turn = edit.orientation;
    if (turn !== null && !(Number.isInteger(turn) && turn >= 1 && turn <= 8)) {
      throw bad('`orientation` must be an integer from 1 to 8, or null.');
    }
    out.orientation = turn;
  }
  return out;
}

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(`${text}\0`);

/**
 * Apply an edit to an EXIF block.
 * @param source the TIFF bytes, or undefined when the file has no EXIF
 * @returns the new block, or null when no EXIF is left
 */
export function editExif(source: Uint8Array | undefined, edit: MetadataEdit): Uint8Array | null {
  const tiff = new Tiff(source);
  const root: Directory | null = source ? tiff.read(tiff.root) : { offset: 0, size: 0, entries: [], next: 0 };
  if (!root) throw new MetadataError('damaged', 'The EXIF block of this file is damaged: no main directory.');

  // Copies of XMP, IPTC and the Photoshop block stored as TIFF tags are not
  // edited, so they go: they would keep the old values.
  for (const tag of [0x02bc, 0x83bb, 0x8649]) tiff.remove(root.entries, tag);
  for (const [key, tag] of TEXT_TAGS) {
    const value = edit[key];
    if (value === undefined) continue;
    if (value === null) tiff.remove(root.entries, tag);
    else tiff.set(root.entries, tag, ASCII, utf8(value));
  }
  if (edit.orientation !== undefined) {
    if (edit.orientation === null) tiff.remove(root.entries, TAG_ORIENTATION);
    else tiff.set(root.entries, TAG_ORIENTATION, SHORT, tiff.number(edit.orientation, 2));
  }

  /** Replace the directory a pointer leads to with a new list of entries. */
  const replace = (tag: number, old: Directory | undefined, entries: Entry[], blankValues: boolean): void => {
    if (old) tiff.discard(old, blankValues);
    tiff.remove(root.entries, tag);
    if (entries.length) tiff.set(root.entries, tag, LONG, tiff.number(tiff.write(entries, old?.next ?? 0, old), 4));
  };

  if (edit.takenAt !== undefined || edit.location !== undefined) {
    const old = tiff.child(root.entries, TAG_EXIF_IFD);
    const entries = old ? [...old.entries] : [];
    if (edit.takenAt !== undefined) {
      for (const tag of [TAG_DATE_ORIGINAL, TAG_OFFSET_ORIGINAL, TAG_SUBSEC_ORIGINAL]) tiff.remove(entries, tag);
      const parts = edit.takenAt === null ? null : DATE.exec(edit.takenAt);
      if (parts) {
        const [, y, mo, d, h, mi, s, fraction, zone] = parts;
        tiff.set(entries, TAG_DATE_ORIGINAL, ASCII, utf8(`${y}:${mo}:${d} ${h}:${mi}:${s}`));
        if (zone) tiff.set(entries, TAG_OFFSET_ORIGINAL, ASCII, utf8(zone === 'Z' ? '+00:00' : zone));
        if (fraction) tiff.set(entries, TAG_SUBSEC_ORIGINAL, ASCII, utf8(fraction));
      }
    }
    // The vendor block often repeats the position, in a format nobody documents.
    if (edit.location !== undefined) tiff.remove(entries, TAG_MAKER_NOTE);
    replace(TAG_EXIF_IFD, old, entries, false);
  }

  if (edit.location !== undefined) {
    const old = tiff.child(root.entries, TAG_GPS_IFD);
    // Start from the old entries so that new values can take their place;
    // whatever is not written again below is removed and blanked.
    const entries: Entry[] = old ? [...old.entries] : [];
    const written = new Set<number>();
    const put = (tag: number, type: number, data: Uint8Array): void => {
      written.add(tag);
      tiff.set(entries, tag, type, data);
    };
    const place = edit.location;
    if (place) {
      const rationals = (values: [number, number][]): Uint8Array => {
        const out = new Uint8Array(values.length * 8);
        values.forEach(([n, d], i) => {
          out.set(tiff.number(n, 4), i * 8);
          out.set(tiff.number(d, 4), i * 8 + 4);
        });
        return out;
      };
      const angle = (degrees: number): Uint8Array => {
        // Whole degrees and minutes, seconds to four decimals (about 3 mm).
        let units = Math.round(Math.abs(degrees) * 3600 * 10000);
        const seconds = units % 600000;
        units = (units - seconds) / 600000;
        return rationals([[Math.floor(units / 60), 1], [units % 60, 1], [seconds, 10000]]);
      };
      put(0x0000, BYTE, Uint8Array.of(2, 3, 0, 0));
      put(0x0001, ASCII, utf8(place.latitude < 0 ? 'S' : 'N'));
      put(0x0002, RATIONAL, angle(place.latitude));
      put(0x0003, ASCII, utf8(place.longitude < 0 ? 'W' : 'E'));
      put(0x0004, RATIONAL, angle(place.longitude));
      if (place.altitude !== undefined) {
        put(0x0005, BYTE, Uint8Array.of(place.altitude < 0 ? 1 : 0));
        put(0x0006, RATIONAL, rationals([[Math.round(Math.abs(place.altitude) * 100), 100]]));
      }
    }
    // A copy: `remove` takes entries out of the list that is being walked.
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const entry of [...entries]) if (!written.has(entry.tag)) tiff.remove(entries, entry.tag);
    replace(TAG_GPS_IFD, old, entries, false);
  }

  if (!root.entries.length && !root.next) return null;
  if (source) tiff.discard(root, false);
  tiff.root = tiff.write(root.entries, root.next, source ? root : undefined);
  return tiff.finish();
}

/** Text of an ASCII entry: UTF-8 if it is valid UTF-8, Latin-1 otherwise. */
function text(bytes: Uint8Array | null): string | undefined {
  if (!bytes) return undefined;
  const end = bytes.indexOf(0);
  const body = end < 0 ? bytes : bytes.subarray(0, end);
  let value: string;
  try {
    value = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    // In pieces: one call with a long value overflows the stack.
    value = '';
    for (let at = 0; at < body.length; at += 8192) value += String.fromCharCode(...body.subarray(at, at + 8192));
  }
  return value.trim() || undefined;
}

/** Read the editable fields from an EXIF block. Unreadable parts are left out. */
export function readExif(source: Uint8Array): MetadataValues {
  const out: MetadataValues = {};
  try {
    const tiff = new Tiff(source);
    const root = tiff.read(tiff.root);
    if (!root) return out;
    const value = (entries: Entry[], tag: number): Uint8Array | null => {
      const entry = entries.find((e) => e.tag === tag);
      return entry ? tiff.value(entry) : null;
    };
    for (const [key, tag] of TEXT_TAGS) {
      const found = text(value(root.entries, tag));
      if (found) out[key] = found;
    }
    const turn = value(root.entries, TAG_ORIENTATION);
    if (turn?.length === 2) {
      const n = new DataView(turn.buffer, turn.byteOffset, 2).getUint16(0, tiff.little);
      if (n >= 1 && n <= 8) out.orientation = n as Orientation;
    }
    const child = (tag: number): Directory | undefined => {
      try {
        return tiff.child(root.entries, tag);
      } catch {
        return undefined;
      }
    };
    const exif = child(TAG_EXIF_IFD);
    if (exif) {
      const date = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(text(value(exif.entries, TAG_DATE_ORIGINAL)) ?? '');
      if (date) {
        const fraction = /^\d+$/.exec(text(value(exif.entries, TAG_SUBSEC_ORIGINAL)) ?? '');
        const zone = /^[+-]\d{2}:\d{2}$/.exec(text(value(exif.entries, TAG_OFFSET_ORIGINAL)) ?? '');
        out.takenAt =
          `${date[1]}-${date[2]}-${date[3]}T${date[4]}:${date[5]}:${date[6]}` +
          (fraction ? `.${fraction[0]}` : '') +
          (zone ? zone[0] : '');
      }
    }
    const gps = child(TAG_GPS_IFD);
    if (gps) {
      const numbers = (tag: number): number[] | null => {
        const bytes = value(gps.entries, tag);
        if (!bytes || bytes.length % 8) return null;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
        const list: number[] = [];
        for (let at = 0; at < bytes.length; at += 8) {
          const d = view.getUint32(at + 4, tiff.little);
          list.push(d ? view.getUint32(at, tiff.little) / d : NaN);
        }
        return list;
      };
      const angle = (tag: number, refTag: number, negative: string): number | null => {
        const parts = numbers(tag);
        if (!parts || parts.length !== 3 || parts.some(Number.isNaN)) return null;
        const degrees = parts[0] + parts[1] / 60 + parts[2] / 3600;
        const rounded = Math.round(degrees * 1e7) / 1e7;
        return text(value(gps.entries, refTag)) === negative ? -rounded : rounded;
      };
      const latitude = angle(0x0002, 0x0001, 'S');
      const longitude = angle(0x0004, 0x0003, 'W');
      if (latitude !== null && longitude !== null) {
        const place: GeoLocation = { latitude, longitude };
        const height = numbers(0x0006);
        if (height?.length === 1 && !Number.isNaN(height[0])) {
          const below = value(gps.entries, 0x0005)?.[0] === 1;
          place.altitude = Math.round(height[0] * 100) / 100 * (below ? -1 : 1);
        }
        out.location = place;
      }
    }
  } catch {
    // A damaged block simply has nothing more to show.
  }
  return out;
}
