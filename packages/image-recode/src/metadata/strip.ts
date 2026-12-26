// Removing all metadata from a file without re-encoding it.
// Loaded only when `stripMetadata` is used.

import { stripAll as shared } from '../../../edit-metadata/src/image/strip.ts';
import { own } from './own.ts';

/**
 * Remove all metadata from an encoded file.
 * @returns the new file; the same array when there was nothing to remove
 */
export function stripAll(file: Uint8Array): Uint8Array {
  return own(() => shared(file));
}
