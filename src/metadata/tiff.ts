// Editing an EXIF (TIFF) block in place.
//
// Unlike the rebuild in exif.ts, nothing that is not being changed moves:
// vendor blocks such as MakerNote contain offsets counted from the start of
// the block, and unknown tags may too. So changed directories and new values
// are appended at the end, pointers are redirected to them, and the bytes
// they replace are overwritten with zeros.

import { ImageRecodeError } from '../errors.ts';

/** Bytes per value for each TIFF type (index = type number). */
const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];
// UTF-8 text, added by Exif 3.0.
TYPE_SIZE[129] = 1;

export interface Entry {
  tag: number;
  type: number;
  count: number;
  /** The 4-byte value field: the value itself when it fits, else its offset. */
  field: Uint8Array;
}

export interface Directory {
  offset: number;
  /** Bytes the directory table takes in the block, as it was read. */
  size: number;
  entries: Entry[];
  /** Offset of the next directory in the chain, 0 for none. */
  next: number;
}

const invalid = (what: string): ImageRecodeError =>
  new ImageRecodeError('metadata-invalid', `The EXIF block of this file is damaged: ${what}.`);

export class Tiff {
  readonly little: boolean;
  private bytes: Uint8Array;
  private size: number;
  /**
   * Length of the block as it was opened. Offsets found in the block are
   * trusted only below this mark: in a damaged block a stray offset must not
   * reach into what this edit has appended.
   */
  private readonly original: number;
  /** Ranges written during this edit; blanking skips them. */
  private readonly fresh: [number, number][] = [];

  /** Open an existing block, or start an empty little-endian one. */
  constructor(source?: Uint8Array) {
    if (!source) {
      this.bytes = Uint8Array.of(0x49, 0x49, 42, 0, 0, 0, 0, 0);
      this.size = 8;
      this.original = 8;
      this.little = true;
      return;
    }
    const little = source[0] === 0x49 && source[1] === 0x49;
    if (source.length < 8 || (!little && !(source[0] === 0x4d && source[1] === 0x4d))) throw invalid('no TIFF header');
    this.bytes = new Uint8Array(source);
    this.size = source.length;
    this.original = source.length;
    this.little = little;
    if (this.u16(2) !== 42) throw invalid('wrong TIFF version');
  }

  private get view(): DataView {
    return new DataView(this.bytes.buffer);
  }

  u16(at: number): number {
    return this.view.getUint16(at, this.little);
  }

  u32(at: number): number {
    return this.view.getUint32(at, this.little);
  }

  /** A number in the byte order of the block. */
  number(value: number, bytes: 2 | 4): Uint8Array {
    const out = new Uint8Array(bytes);
    const view = new DataView(out.buffer);
    if (bytes === 2) view.setUint16(0, value, this.little);
    else view.setUint32(0, value, this.little);
    return out;
  }

  get root(): number {
    return this.u32(4);
  }

  set root(offset: number) {
    this.bytes.set(this.number(offset, 4), 4);
  }

  /** Read a directory; null when it does not lie inside the block. */
  read(offset: number): Directory | null {
    if (offset < 8 || offset + 2 > this.original) return null;
    const count = this.u16(offset);
    const end = offset + 2 + count * 12;
    if (end + 4 > this.original) return null;
    const entries: Entry[] = [];
    for (let at = offset + 2; at < end; at += 12) {
      entries.push({
        tag: this.u16(at),
        type: this.u16(at + 2),
        count: this.u32(at + 4),
        field: this.bytes.slice(at + 8, at + 12),
      });
    }
    return { offset, size: end + 4 - offset, entries, next: this.u32(end) };
  }

  /** Where the value of an entry lies outside its field; null if it is inline or out of range. */
  private outside(entry: Entry): { start: number; length: number } | null {
    const length = (TYPE_SIZE[entry.type] ?? 0) * entry.count;
    if (length <= 4) return null;
    const start = new DataView(entry.field.buffer).getUint32(0, this.little);
    return start >= 8 && start + length <= this.original ? { start, length } : null;
  }

  /** The value bytes of an entry; null when they cannot be read. */
  value(entry: Entry): Uint8Array | null {
    const length = (TYPE_SIZE[entry.type] ?? 0) * entry.count;
    if (!length) return null;
    if (length <= 4) return entry.field.subarray(0, length);
    const range = this.outside(entry);
    return range ? this.bytes.slice(range.start, range.start + range.length) : null;
  }

  /** The directory an entry points to. */
  child(entries: Entry[], tag: number): Directory | undefined {
    const pointer = entries.find((e) => e.tag === tag);
    if (!pointer) return undefined;
    const value = this.value(pointer);
    const directory = value?.length === 4 ? this.read(new DataView(value.buffer).getUint32(0, this.little)) : null;
    if (!directory) throw invalid(`directory 0x${tag.toString(16)} cannot be read`);
    return directory;
  }

  /** Blank old bytes, leaving alone whatever this edit has written there. */
  private zero(start: number, length: number): void {
    const end = Math.min(start + length, this.original);
    let at = start;
    for (const [from, to] of [...this.fresh].sort((a, b) => a[0] - b[0])) {
      if (to <= at || from >= end) continue;
      this.bytes.fill(0, at, Math.max(at, from));
      at = Math.max(at, to);
    }
    this.bytes.fill(0, at, Math.max(at, end));
  }

  /** Write into space that an old value or directory occupied. */
  private reuse(data: Uint8Array, at: number, room: number): void {
    this.zero(at, room);
    this.bytes.set(data, at);
    this.fresh.push([at, at + data.length]);
  }

  /** Append bytes at an even offset and return that offset. */
  private append(data: Uint8Array): number {
    const at = this.size + (this.size & 1);
    const end = at + data.length;
    if (end > this.bytes.length) {
      const grown = new Uint8Array(Math.max(end, this.bytes.length * 2));
      grown.set(this.bytes.subarray(0, this.size));
      this.bytes = grown;
    }
    this.bytes.set(data, at);
    this.size = end;
    return at;
  }

  /** Remove an entry (every copy of it, in a damaged block) from a list, blanking its value. */
  remove(entries: Entry[], tag: number): void {
    for (let index = entries.length - 1; index >= 0; index--) {
      if (entries[index].tag !== tag) continue;
      // Where a value of an unknown type lies cannot be told, so it could not be blanked.
      if (!TYPE_SIZE[entries[index].type]) throw invalid(`tag 0x${tag.toString(16)} has an unknown type`);
      const range = this.outside(entries[index]);
      if (range) this.zero(range.start, range.length);
      entries.splice(index, 1);
    }
  }

  /** Add or replace an entry. `data` is the value in the byte order of the block. */
  set(entries: Entry[], tag: number, type: number, data: Uint8Array): void {
    // A value that fits where the old one was goes there, so that repeated
    // edits do not make the block grow; otherwise it is appended.
    const old = entries.find((e) => e.tag === tag);
    const room = old ? this.outside(old) : null;
    this.remove(entries, tag);
    const field = new Uint8Array(4);
    if (data.length <= 4) {
      field.set(data);
    } else if (room && data.length <= room.length) {
      this.reuse(data, room.start, room.length);
      field.set(this.number(room.start, 4));
    } else {
      field.set(this.number(this.append(data), 4));
    }
    entries.push({ tag, type, count: data.length / TYPE_SIZE[type], field });
  }

  /** Blank a directory that is being replaced or dropped. */
  discard(directory: Directory, withValues: boolean): void {
    if (withValues) {
      for (const entry of directory.entries) {
        const range = this.outside(entry);
        if (range) this.zero(range.start, range.length);
      }
    }
    this.zero(directory.offset, directory.size);
  }

  /**
   * Write a directory and return its offset: in the place of the directory
   * it replaces when it fits there, otherwise at the end of the block.
   */
  write(entries: Entry[], next: number, replaces?: Directory): number {
    const sorted = [...entries].sort((a, b) => a.tag - b.tag);
    const table = new Uint8Array(2 + sorted.length * 12 + 4);
    table.set(this.number(sorted.length, 2));
    sorted.forEach((entry, i) => {
      const at = 2 + i * 12;
      table.set(this.number(entry.tag, 2), at);
      table.set(this.number(entry.type, 2), at + 2);
      table.set(this.number(entry.count, 4), at + 4);
      table.set(entry.field, at + 8);
    });
    table.set(this.number(next, 4), table.length - 4);
    if (replaces && table.length <= replaces.size) {
      this.reuse(table, replaces.offset, replaces.size);
      return replaces.offset;
    }
    return this.append(table);
  }

  /** The block as it stands, without trimming. */
  finishWhole(): Uint8Array {
    return this.bytes.slice(0, this.size);
  }

  finish(): Uint8Array {
    return trim(this.bytes.subarray(0, this.size));
  }
}

/** Tags that point to another directory. */
const POINTERS = [0x8769, 0x8825, 0xa005];
/** Pairs of tags that give offsets and lengths of image data: strips and the thumbnail. */
const DATA_PAIRS = [
  [0x0111, 0x0117],
  [0x0201, 0x0202],
];

/**
 * Cut the blanked tail that removed values leave behind, so that a block
 * shrinks again when fields are removed. Only zero bytes that nothing in the
 * block refers to are cut; a block that cannot be walked is returned whole.
 */
function trim(bytes: Uint8Array): Uint8Array {
  let tiff: Tiff;
  try {
    tiff = new Tiff(bytes);
  } catch {
    return bytes.slice();
  }
  const whole = tiff.finishWhole();
  let used = 8;
  const seen = new Set<number>();
  const numbers = (entry: Entry | undefined): number[] | null => {
    const value = entry && (entry.type === 3 || entry.type === 4) ? tiff.value(entry) : null;
    if (!value) return null;
    const step = entry?.type === 3 ? 2 : 4;
    const view = new DataView(value.buffer, value.byteOffset, value.length);
    const list: number[] = [];
    for (let at = 0; at < value.length; at += step) {
      list.push(step === 2 ? view.getUint16(at, tiff.little) : view.getUint32(at, tiff.little));
    }
    return list;
  };
  const walk = (offset: number): boolean => {
    if (seen.has(offset)) return true;
    if (seen.size > 64) return false;
    seen.add(offset);
    const directory = tiff.read(offset);
    if (!directory) return false;
    used = Math.max(used, offset + directory.size);
    for (const entry of directory.entries) {
      const length = (TYPE_SIZE[entry.type] ?? 0) * entry.count;
      if (length <= 4) continue;
      const start = new DataView(entry.field.buffer).getUint32(0, tiff.little);
      if (start + length > whole.length) return false;
      used = Math.max(used, start + length);
    }
    for (const [offsets, lengths] of DATA_PAIRS) {
      const starts = numbers(directory.entries.find((e) => e.tag === offsets));
      const sizes = numbers(directory.entries.find((e) => e.tag === lengths));
      if (!starts && !sizes) continue;
      if (!starts || !sizes || starts.length !== sizes.length) return false;
      for (let i = 0; i < starts.length; i++) used = Math.max(used, starts[i] + sizes[i]);
    }
    for (const tag of POINTERS) {
      const pointer = numbers(directory.entries.find((e) => e.tag === tag));
      if (pointer && !(pointer.length === 1 && walk(pointer[0]))) return false;
    }
    return directory.next === 0 || walk(directory.next);
  };
  if (!walk(tiff.root) || used >= whole.length) return whole;
  return whole.subarray(used).every((b) => b === 0) ? whole.slice(0, used) : whole;
}
