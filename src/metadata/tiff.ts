// Editing an EXIF (TIFF) block in place.
//
// Unlike the rebuild in exif.ts, nothing that is not being changed moves:
// vendor blocks such as MakerNote contain offsets counted from the start of
// the block, and unknown tags may too. So changed directories and new values
// are appended at the end, pointers are redirected to them, and the bytes
// they replace are overwritten with zeros.

import { ImageRecodeError } from '../errors.ts';
import { TYPE_SIZE } from './exif.ts';

export interface Entry {
  tag: number;
  type: number;
  count: number;
  /** The 4-byte value field: the value itself when it fits, else its offset. */
  field: Uint8Array;
}

export interface Directory {
  offset: number;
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

  /** Open an existing block, or start an empty little-endian one. */
  constructor(source?: Uint8Array) {
    if (!source) {
      this.bytes = Uint8Array.of(0x49, 0x49, 42, 0, 0, 0, 0, 0);
      this.size = 8;
      this.little = true;
      return;
    }
    const little = source[0] === 0x49 && source[1] === 0x49;
    if (source.length < 8 || (!little && !(source[0] === 0x4d && source[1] === 0x4d))) throw invalid('no TIFF header');
    this.bytes = new Uint8Array(source);
    this.size = source.length;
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
    if (offset < 8 || offset + 2 > this.size) return null;
    const count = this.u16(offset);
    const end = offset + 2 + count * 12;
    if (end + 4 > this.size) return null;
    const entries: Entry[] = [];
    for (let at = offset + 2; at < end; at += 12) {
      entries.push({
        tag: this.u16(at),
        type: this.u16(at + 2),
        count: this.u32(at + 4),
        field: this.bytes.slice(at + 8, at + 12),
      });
    }
    return { offset, entries, next: this.u32(end) };
  }

  /** Where the value of an entry lies outside its field; null if it is inline or out of range. */
  private outside(entry: Entry): { start: number; length: number } | null {
    const length = (TYPE_SIZE[entry.type] ?? 0) * entry.count;
    if (length <= 4) return null;
    const start = new DataView(entry.field.buffer).getUint32(0, this.little);
    return start >= 8 && start + length <= this.size ? { start, length } : null;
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

  private zero(start: number, length: number): void {
    this.bytes.fill(0, start, start + length);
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

  /** Remove an entry from a list, blanking its value. */
  remove(entries: Entry[], tag: number): void {
    const index = entries.findIndex((e) => e.tag === tag);
    if (index < 0) return;
    const range = this.outside(entries[index]);
    if (range) this.zero(range.start, range.length);
    entries.splice(index, 1);
  }

  /** Add or replace an entry. `data` is the value in the byte order of the block. */
  set(entries: Entry[], tag: number, type: number, data: Uint8Array): void {
    this.remove(entries, tag);
    const field = new Uint8Array(4);
    if (data.length <= 4) field.set(data);
    else field.set(this.number(this.append(data), 4));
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
    this.zero(directory.offset, 2 + directory.entries.length * 12 + 4);
  }

  /** Write a directory at the end of the block and return its offset. */
  write(entries: Entry[], next: number): number {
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
    return this.append(table);
  }

  finish(): Uint8Array {
    return this.bytes.slice(0, this.size);
  }
}
