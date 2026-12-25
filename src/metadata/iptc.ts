// JPEG files can carry a third copy of author, caption, date and place: the
// IPTC record inside the Photoshop block (APP13). This library does not write
// IPTC, but when a field is changed its old IPTC value must not stay behind.

import { ImageRecodeError } from '../errors.ts';
import type { MetadataEdit } from '../types.ts';

/** IPTC application record (record 2) data sets per editable field. */
const DATA_SETS: Record<string, number[]> = {
  author: [80],
  description: [120],
  copyright: [116],
  takenAt: [55, 60],
  location: [26, 27, 90, 92, 95, 100, 101],
};

const RESOURCE_IPTC = 0x0404;
const RESOURCE_IPTC_DIGEST = 0x0425;

const damaged = (): ImageRecodeError =>
  new ImageRecodeError('metadata-invalid', 'The IPTC block of this file is damaged and cannot be edited.');

/** Remove data sets from an IPTC record. */
function strip(record: Uint8Array, drop: Set<number>): Uint8Array {
  const kept: Uint8Array[] = [];
  let size = 0;
  for (let at = 0; at < record.length; ) {
    // Trailing padding is allowed; anything else must be a data set marker.
    if (record[at] === 0 && record.subarray(at).every((b) => b === 0)) break;
    if (record[at] !== 0x1c || at + 5 > record.length) throw damaged();
    const length = (record[at + 3] << 8) | record[at + 4];
    // Bit 15 announces an extended length, which no camera writes.
    if (length & 0x8000 || at + 5 + length > record.length) throw damaged();
    if (!(record[at + 1] === 2 && drop.has(record[at + 2]))) {
      kept.push(record.subarray(at, at + 5 + length));
      size += 5 + length;
    }
    at += 5 + length;
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of kept) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * Remove the fields an edit changes from a Photoshop block.
 * @param payload the APP13 payload after "Photoshop 3.0\0"
 * @returns the new payload, or the same array when nothing had to change
 */
export function stripIptc(payload: Uint8Array, edit: MetadataEdit): Uint8Array {
  const drop = new Set<number>();
  for (const [field, sets] of Object.entries(DATA_SETS)) {
    if (edit[field as keyof MetadataEdit] !== undefined) sets.forEach((n) => drop.add(n));
  }
  if (!drop.size) return payload;

  const parts: Uint8Array[] = [];
  let changed = false;
  for (let at = 0; at < payload.length; ) {
    // Resource: "8BIM", id, Pascal-string name padded to even, size, data padded to even.
    if (at + 12 > payload.length || String.fromCharCode(...payload.subarray(at, at + 4)) !== '8BIM') throw damaged();
    const id = (payload[at + 4] << 8) | payload[at + 5];
    const nameEnd = at + 6 + ((1 + payload[at + 6] + 1) & ~1);
    if (nameEnd + 4 > payload.length) throw damaged();
    const size = new DataView(payload.buffer, payload.byteOffset + nameEnd, 4).getUint32(0);
    const end = nameEnd + 4 + size;
    if (end > payload.length) throw damaged();
    const next = Math.min(payload.length, end + (size & 1));
    if (id === RESOURCE_IPTC) {
      const record = strip(payload.subarray(nameEnd + 4, end), drop);
      if (record.length !== size) {
        changed = true;
        const head = new Uint8Array(nameEnd + 4 - at);
        head.set(payload.subarray(at, nameEnd));
        new DataView(head.buffer).setUint32(head.length - 4, record.length);
        parts.push(head, record);
        if (record.length & 1) parts.push(new Uint8Array(1));
      } else {
        parts.push(payload.subarray(at, next));
      }
    } else {
      parts.push(payload.subarray(at, next));
    }
    at = next;
  }
  if (!changed) return payload;
  // The digest is a checksum of the IPTC record; a stale one makes some
  // programs think the record is newer than XMP. Without it they compare values.
  const kept = parts.filter((part) => {
    const isResource = part.length >= 6 && String.fromCharCode(...part.subarray(0, 4)) === '8BIM';
    return !(isResource && ((part[4] << 8) | part[5]) === RESOURCE_IPTC_DIGEST);
  });
  const out = new Uint8Array(kept.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of kept) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
