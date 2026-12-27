// Removing the place from the pictures after the first of a multi-picture
// JPEG, when editMetadata changes or removes the place. Apart from mpf.ts, so
// that stripMetadata does not carry the editors of EXIF and XMP.

import { EXIF_PREFIX, XMP_PREFIX, startsWith } from './container.ts';
import { editExif } from './fields.ts';
import { blank, eachNested } from './mpf.ts';
import { editXmp } from './xmp-fields.ts';

/** Write `data` at `from`, then `fill` up to `end`; false when it does not fit. */
function overwrite(file: Uint8Array, from: number, end: number, data: Uint8Array, fill: number): boolean {
  if (from + data.length > end) return false;
  file.set(data, from);
  file.fill(fill, from + data.length, end);
  return true;
}

/**
 * Remove GPS and the other place fields, in place, from EXIF and XMP of the
 * pictures after the first. A block that cannot be rewritten in its own
 * length becomes an empty comment.
 */
export function unplaceNested(file: Uint8Array): void {
  eachNested(file, (at, marker, payload, next) => {
    if (marker !== 0xe1) return;
    const exif = startsWith(file, EXIF_PREFIX, payload);
    if (!exif && !startsWith(file, XMP_PREFIX, payload)) return;
    const from = payload + (exif ? EXIF_PREFIX : XMP_PREFIX).length;
    let edited: Uint8Array | null;
    try {
      edited = exif ? editExif(file.slice(from, next), { location: null }) : editXmp(file.slice(from, next), { location: null });
    } catch {
      edited = null;
    }
    if (!edited || !overwrite(file, from, next, edited, exif ? 0 : 0x20)) blank(file, at, next);
  });
}
