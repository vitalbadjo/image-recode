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
  | 'metadata-failed'
  /**
   * `fit: 'cover'` asked for a size larger than the image and `upscale` is off:
   * the image was cropped to the proportions and not enlarged, so the result is smaller.
   */
  | 'resize-limited'
  /** The input is an animated GIF and only its first frame was converted; convertGif from 'image-recode/gif' keeps them all. */
  | 'animation-lost'
  /**
   * The SVG pointed at pictures or parts in other files (`image`, `feImage`, `use`); they are not loaded and
   * were left out. Pictures written into the file as `data:` stay.
   */
  | 'svg-external-lost';

/** How the image is fitted to the size given in `resize`. */
export type ResizeFit =
  /** The whole image fits within the size; one side may come out shorter. Nothing is cut. */
  | 'inside'
  /** Exactly the size; what does not fit is cut off evenly from both sides. */
  | 'cover'
  /** Exactly the size; the whole image is inside, the rest is background or transparent. */
  | 'contain';

export interface ResizeOptions {
  /** Pixels, after the image is turned as its EXIF says. */
  width?: number;
  /** Pixels. `fit: 'cover'` and `'contain'` need both sides, `'inside'` at least one. */
  height?: number;
  /** Default 'inside'. */
  fit?: ResizeFit;
  /**
   * Allow enlarging a smaller image. Default false. An SVG has no pixels to
   * run out of and is drawn at the size asked for; only `false` keeps it at its own size.
   */
  upscale?: boolean;
}

// The metadata fields are defined with the code that reads and writes them.
export type { GeoLocation, MetadataEdit, MetadataValues, Orientation } from '../../edit-metadata/src/image/types.ts';
