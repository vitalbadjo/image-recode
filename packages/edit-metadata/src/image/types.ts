// Public types of the image entry.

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
