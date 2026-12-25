// Reading and changing single metadata fields without touching the image.
// Loaded only when `readMetadata`, `editMetadata` or the `editMetadata`
// option of `convertImage` is used.

import { ImageRecodeError } from '../errors.ts';
import { detectFormat } from '../signature.ts';
import type { MetadataEdit, MetadataValues } from '../types.ts';
import { readBlocks } from './container.ts';
import { checkEdit, editExif, readExif } from './fields.ts';
import { stripIptc } from './iptc.ts';
import { changeBlocks, type BlockChange } from './replace.ts';
import { editXmp, readXmp } from './xmp-fields.ts';

export { checkEdit } from './fields.ts';

const unsupported = (): ImageRecodeError =>
  new ImageRecodeError('unsupported-format', 'Metadata can be read and edited in JPEG, PNG and WebP files only.');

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
  if (!Object.keys(checked).length) return file;
  if (checked.orientation !== undefined && format === 'webp') {
    throw new ImageRecodeError(
      'invalid-options',
      '`orientation` cannot be edited in WebP: some browsers turn a WebP by its orientation tag and some ignore it.',
    );
  }
  if (blocks.hiddenXmp) {
    throw new ImageRecodeError(
      'metadata-invalid',
      'This PNG stores its XMP compressed, which cannot be edited; the old values would stay in the file.',
    );
  }

  const change: BlockChange = {};
  const exif = editExif(blocks.exif, checked);
  if (exif || blocks.exif) change.exif = exif;
  // XMP is updated when the file has it, never created.
  if (blocks.xmp) change.xmp = editXmp(blocks.xmp, checked);
  if (format === 'jpeg') change.photoshop = (payload) => stripIptc(payload, checked);
  return changeBlocks(file, format, change);
}
