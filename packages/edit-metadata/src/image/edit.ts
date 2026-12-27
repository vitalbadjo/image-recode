// Reading and changing single metadata fields without touching the image.

import { MetadataError } from './errors.ts';
import { detectFormat } from './signature.ts';
import type { MetadataEdit, MetadataValues } from './types.ts';
import { readBlocks } from './container.ts';
import { checkEdit, editExif, readExif } from './fields.ts';
import { stripIptc } from './iptc.ts';
import { findMpf } from './mpf.ts';
import { unplaceNested } from './mpf-place.ts';
import { changeBlocks, type BlockChange } from './replace.ts';
import { editXmp, readXmp } from './xmp-fields.ts';

export { checkEdit } from './fields.ts';

const unsupported = (): MetadataError =>
  new MetadataError('unsupported-format', 'Metadata can be read and edited in JPEG, PNG and WebP files only.');

const latin1 = (bytes: Uint8Array): string => {
  let text = '';
  for (let at = 0; at < bytes.length; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return text;
};

/** The editable fields of a file. EXIF wins; XMP fills in what EXIF lacks. */
export function readFields(file: Uint8Array): MetadataValues {
  const blocks = readBlocks(file);
  if (!blocks) throw unsupported();
  // Reading never fails on damaged metadata: what cannot be read is left out.
  const safe = (read: (block: Uint8Array) => MetadataValues, block: Uint8Array | undefined): MetadataValues => {
    try {
      return block ? read(block) : {};
    } catch {
      return {};
    }
  };
  const fromXmp = safe(readXmp, blocks.xmp);
  const fromExif = safe(readExif, blocks.exif);
  return { ...fromXmp, ...fromExif };
}

/**
 * Apply an edit to an encoded file.
 * @returns the new file; the same array when the edit is empty
 */
export function editFields(file: Uint8Array, edit: MetadataEdit): Uint8Array {
  const format = detectFormat(file);
  const blocks = readBlocks(file);
  if (!format || !blocks) throw unsupported();
  const checked = checkEdit(edit);
  // What `readMetadata` gave can be handed back unchanged, also for a WebP, whose orientation cannot be edited.
  if (format === 'webp' && checked.orientation !== undefined && checked.orientation === readFields(file).orientation) {
    delete checked.orientation;
  }
  if (!Object.keys(checked).length) return file;
  if (checked.orientation !== undefined && format === 'webp') {
    throw new MetadataError(
      'unsupported-field',
      '`orientation` cannot be edited in WebP: some browsers turn a WebP by its orientation tag and some ignore it.',
    );
  }
  if (blocks.hiddenXmp) {
    throw new MetadataError(
      'damaged',
      'This PNG also keeps metadata compressed or in text chunks, which cannot be edited; the old values would stay in the file.',
    );
  }
  // The extension of a very large XMP packet is not edited. It usually holds
  // picture data, but a place in it would stay behind when the place is edited.
  if (checked.location !== undefined && blocks.extendedXmp?.some((part) => /GPS|Gps|:(City|State|Country|Location)/.test(latin1(part)))) {
    throw new MetadataError(
      'damaged',
      'This JPEG keeps a place in its extended XMP, which cannot be edited; the old place would stay in the file.',
    );
  }

  const change: BlockChange = {};
  const exif = editExif(blocks.exif, checked);
  if (exif || blocks.exif) change.exif = exif;
  // XMP is updated when the file has it, never created.
  if (blocks.xmp) change.xmp = editXmp(blocks.xmp, checked);
  if (format === 'jpeg') change.photoshop = (payload) => stripIptc(payload, checked);
  const out = changeBlocks(file, format, change);
  // A new place, or none, also goes for the pictures after the first: an HDR gain map or a second view keeps its own GPS.
  if (format === 'jpeg' && checked.location !== undefined && findMpf(out) >= 0) {
    const copy = out === file ? file.slice() : out;
    unplaceNested(copy);
    return copy.every((byte, i) => byte === file[i]) && copy.length === file.length ? file : copy;
  }
  return out;
}
