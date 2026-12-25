export type TiffValue =
  | string
  | number[]
  | [number, number][]
  | Uint8Array
  | { ifd: TiffEntry[] }
  | { blob: Uint8Array };
export type TiffEntry = [tag: number, type: number, value: TiffValue];

export function buildTiff(options: { little?: boolean; ifd0: TiffEntry[]; ifd1?: TiffEntry[] }): Uint8Array;
export const MAKER_NOTE: string;
export const THUMBNAIL: Uint8Array;
export function sampleExif(options?: {
  little?: boolean;
  orientation?: number;
  gps?: boolean;
  makerNote?: boolean;
  thumbnail?: boolean;
}): Uint8Array;
export function sampleXmp(options?: { orientation?: number }): Uint8Array;
