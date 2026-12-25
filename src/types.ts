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
  | 'resize-limited';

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
  /** Allow enlarging a smaller image. Default false. */
  upscale?: boolean;
}

/** EXIF orientation: 1 is upright, 3 is upside down, 6 and 8 are quarter turns, 2/4/5/7 are mirrored. */
export type Orientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export interface GeoLocation {
  /** Degrees, north is positive: -90..90. */
  latitude: number;
  /** Degrees, east is positive: -180..180. */
  longitude: number;
  /** Metres above sea level; negative is below. */
  altitude?: number;
}

/** The metadata fields this library can read and change. */
export interface MetadataValues {
  author?: string;
  description?: string;
  copyright?: string;
  /**
   * When the photo was taken, as local time with an optional UTC offset:
   * `2024-05-06T07:08:09+02:00`. A string and not a Date, because EXIF
   * stores the wall-clock time and a Date would lose it.
   */
  takenAt?: string;
  location?: GeoLocation;
  orientation?: Orientation;
}

/** A change to metadata: a value sets the field, null removes it, a missing key leaves it alone. */
export type MetadataEdit = { [K in keyof MetadataValues]?: MetadataValues[K] | null };
