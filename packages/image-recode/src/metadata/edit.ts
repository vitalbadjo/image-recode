// Reading and changing single metadata fields without touching the image.
// Loaded only when `readMetadata`, `editMetadata` or the `editMetadata`
// option of `convertImage` is used.

import * as shared from '../../../edit-metadata/src/image/edit.ts';
import type { MetadataEdit, MetadataValues } from '../types.ts';
import { own } from './own.ts';

/** Check an edit and return it with only the keys that were given. */
export function checkEdit(edit: MetadataEdit): MetadataEdit {
  return own(() => shared.checkEdit(edit));
}

/** The editable fields of a file. EXIF wins; XMP fills in what EXIF lacks. */
export function readFields(file: Uint8Array): MetadataValues {
  return own(() => shared.readFields(file));
}

/**
 * Apply an edit to an encoded file.
 * @returns the new file; the same array when the edit is empty
 */
export function editFields(file: Uint8Array, edit: MetadataEdit): Uint8Array {
  return own(() => shared.editFields(file, edit));
}
