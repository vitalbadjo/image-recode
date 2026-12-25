// Public types shared by the entry point and the lazily loaded parts.

/**
 * What to do with EXIF and XMP of the input.
 * - 'strip' (default): nothing is carried over.
 * - 'keep': EXIF and XMP are carried over without the place the photo was taken.
 * - 'keep-with-gps': the same, and the place is kept too.
 */
export type MetadataMode = 'strip' | 'keep' | 'keep-with-gps';

/** Something that was left out of the result. The conversion itself succeeded. */
export type ConvertWarning =
  /** The EXIF block of the input could not be read; it was dropped. */
  | 'exif-invalid'
  /** The EXIF block does not fit into a JPEG segment (64 KB); it was dropped. */
  | 'exif-too-large'
  /** The XMP packet of the input is not readable UTF-8 XMP; it was dropped. */
  | 'xmp-invalid'
  /** The XMP packet does not fit into a JPEG segment (64 KB); it was dropped. */
  | 'xmp-too-large'
  /** Metadata is read from JPEG, PNG and WebP inputs only; this input is something else. */
  | 'metadata-source-unsupported'
  /** Metadata could not be written into the result; the result has none. */
  | 'metadata-failed';
