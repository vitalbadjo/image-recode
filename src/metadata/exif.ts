// EXIF is a small TIFF file: a header, then "image file directories" (IFDs)
// of 12-byte entries that either hold a value or point to it. To drop parts
// of it the whole structure has to be rebuilt, because the pointers are
// absolute offsets.
//
// What is carried over: the main directory (IFD0), the Exif directory, the
// interoperability directory and, on request, the GPS directory.
// What is always dropped: the thumbnail (IFD1), MakerNote (a vendor blob with
// its own internal offsets, often holding more than the user expects), an
// embedded ICC profile, and XMP/IPTC/Photoshop blocks stored as TIFF tags.

/** Bytes per value for TIFF field types 1..13. */
const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];
// UTF-8 text, added by Exif 3.0.
TYPE_SIZE[129] = 1;

const TAG_IMAGE_WIDTH = 0x0100;
const TAG_IMAGE_HEIGHT = 0x0101;
const TAG_ORIENTATION = 0x0112;
const TAG_EXIF_IFD = 0x8769;
const TAG_GPS_IFD = 0x8825;
const TAG_INTEROP_IFD = 0xa005;
const TAG_COLOR_SPACE = 0xa001;
const TAG_PIXEL_WIDTH = 0xa002;
const TAG_PIXEL_HEIGHT = 0xa003;
const TAG_MAKER_NOTE = 0x927c;

/** Tags that point at image data, other containers or a colour profile. */
const DROP_FROM_IFD0 = new Set([
  0x0111, 0x0117, 0x0144, 0x0145, 0x014a, 0x0201, 0x0202, 0x02bc, 0x83bb, 0x8649, 0x8773,
]);

interface Entry {
  tag: number;
  type: number;
  count: number;
  /** The value, in the byte order of the file. */
  data: Uint8Array;
}

interface Directory {
  entries: Entry[];
  /** Child directories by the tag that points to them. */
  children: Map<number, Directory>;
}

export interface ExifOptions {
  /** Keep the GPS directory. */
  gps: boolean;
  /** Size of the converted image, to correct the size tags. */
  width: number;
  height: number;
}

/**
 * Rebuild an EXIF block for a converted image.
 * @param tiff the TIFF bytes (without the "Exif\0\0" prefix)
 * @returns the new block; an empty array when nothing is left to keep;
 *   null when the input cannot be read
 */
export function rewriteExif(tiff: Uint8Array, options: ExifOptions): Uint8Array | null {
  if (tiff.length < 14) return null;
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;
  if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return null;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  if (view.getUint16(2, little) !== 42) return null;

  // Values may not add up to more than the block itself: entries that all
  // point at the same bytes would otherwise multiply them in the copy.
  let room = tiff.length;

  /** Read one directory; null when it does not fit in the file. */
  const read = (offset: number): Entry[] | null => {
    if (offset < 8 || offset + 2 > tiff.length) return null;
    const count = view.getUint16(offset, little);
    if (offset + 2 + count * 12 > tiff.length) return null;
    const entries: Entry[] = [];
    const seen = new Set<number>();
    for (let i = 0; i < count; i++) {
      const at = offset + 2 + i * 12;
      const tag = view.getUint16(at, little);
      const type = view.getUint16(at + 2, little);
      const values = view.getUint32(at + 4, little);
      const size = TYPE_SIZE[type];
      // Entries that cannot be read are skipped, the rest is kept.
      if (!size || seen.has(tag) || values > 0x1000000) continue;
      const bytes = size * values;
      const start = bytes <= 4 ? at + 8 : view.getUint32(at + 8, little);
      if (start < 8 || start + bytes > tiff.length) continue;
      if (bytes > 4) {
        if (bytes > room) continue;
        room -= bytes;
      }
      seen.add(tag);
      // Copied, so that changing a value never touches the input.
      entries.push({ tag, type, count: values, data: new Uint8Array(tiff.subarray(start, start + bytes)) });
    }
    return entries;
  };

  /** Follow a pointer entry to a child directory. */
  const child = (entries: Entry[], tag: number): Entry[] | null => {
    const pointer = entries.find((e) => e.tag === tag);
    if (!pointer || pointer.data.length !== 4) return null;
    const { buffer, byteOffset } = pointer.data;
    return read(new DataView(buffer, byteOffset, 4).getUint32(0, little));
  };

  const number = (type: number, value: number): Uint8Array => {
    const data = new Uint8Array(type === 3 ? 2 : 4);
    const out = new DataView(data.buffer);
    if (type === 3) out.setUint16(0, value, little);
    else out.setUint32(0, value, little);
    return data;
  };
  /** Overwrite a numeric tag if the directory has it. */
  const set = (entries: Entry[], tag: number, value: number): void => {
    const entry = entries.find((e) => e.tag === tag);
    if (!entry) return;
    entry.type = entry.type === 3 && value <= 0xffff ? 3 : 4;
    entry.count = 1;
    entry.data = number(entry.type, value);
  };

  const main = read(view.getUint32(4, little));
  if (!main) return null;
  const exif = child(main, TAG_EXIF_IFD);
  const gps = options.gps ? child(main, TAG_GPS_IFD) : null;
  const interop = exif ? child(exif, TAG_INTEROP_IFD) : null;

  const pointers = new Set([TAG_EXIF_IFD, TAG_GPS_IFD, TAG_INTEROP_IFD]);
  const root: Directory = {
    entries: main.filter((e) => !pointers.has(e.tag) && !DROP_FROM_IFD0.has(e.tag)),
    children: new Map(),
  };
  // The pixels are already upright and in sRGB, at the new size.
  set(root.entries, TAG_ORIENTATION, 1);
  set(root.entries, TAG_IMAGE_WIDTH, options.width);
  set(root.entries, TAG_IMAGE_HEIGHT, options.height);
  if (exif) {
    const directory: Directory = {
      entries: exif.filter((e) => !pointers.has(e.tag) && e.tag !== TAG_MAKER_NOTE),
      children: new Map(),
    };
    set(directory.entries, TAG_PIXEL_WIDTH, options.width);
    set(directory.entries, TAG_PIXEL_HEIGHT, options.height);
    set(directory.entries, TAG_COLOR_SPACE, 1);
    if (interop?.length) directory.children.set(TAG_INTEROP_IFD, { entries: interop, children: new Map() });
    if (directory.entries.length || directory.children.size) root.children.set(TAG_EXIF_IFD, directory);
  }
  if (gps?.length) root.children.set(TAG_GPS_IFD, { entries: gps, children: new Map() });
  if (!root.entries.length && !root.children.size) return new Uint8Array(0);

  // Lay the directories out one after another, each followed by its values.
  const sizeOf = (directory: Directory): number => {
    let size = 2 + (directory.entries.length + directory.children.size) * 12 + 4;
    for (const entry of directory.entries) if (entry.data.length > 4) size += entry.data.length + (entry.data.length & 1);
    return size;
  };
  const order: Directory[] = [];
  const offsets = new Map<Directory, number>();
  let total = 8;
  const place = (directory: Directory): void => {
    order.push(directory);
    offsets.set(directory, total);
    total += sizeOf(directory);
    for (const next of directory.children.values()) place(next);
  };
  place(root);

  const out = new Uint8Array(total);
  const write = new DataView(out.buffer);
  out.set(tiff.subarray(0, 2));
  write.setUint16(2, 42, little);
  write.setUint32(4, 8, little);
  for (const directory of order) {
    const start = offsets.get(directory) ?? 8;
    const entries: Entry[] = [...directory.entries];
    for (const [tag, next] of directory.children) {
      entries.push({ tag, type: 4, count: 1, data: number(4, offsets.get(next) ?? 0) });
    }
    entries.sort((a, b) => a.tag - b.tag); // TIFF wants ascending tags
    write.setUint16(start, entries.length, little);
    let values = start + 2 + entries.length * 12 + 4; // after the "next directory" pointer, left as 0
    entries.forEach((entry, i) => {
      const at = start + 2 + i * 12;
      write.setUint16(at, entry.tag, little);
      write.setUint16(at + 2, entry.type, little);
      write.setUint32(at + 4, entry.count, little);
      if (entry.data.length <= 4) {
        out.set(entry.data, at + 8);
      } else {
        write.setUint32(at + 8, values, little);
        out.set(entry.data, values);
        values += entry.data.length + (entry.data.length & 1);
      }
    });
  }
  return out;
}
