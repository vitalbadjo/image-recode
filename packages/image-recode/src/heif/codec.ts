// The codec name WebCodecs takes for an HEVC stream. Its own file: HEIC and
// video (video/mp4.ts) both need it, the rest of the HEIC reader only HEIC.

import { ImageRecodeError } from '../errors.ts';

/** The codec name of an HEVC stream from its configuration record (ISO/IEC 14496-15, 8.3.3 and E.3). */
export function hevcCodec(record: Uint8Array): string {
  if (record.length < 23) throw new ImageRecodeError('decode-failed', 'This HEIC or AVIF file is damaged or cut short.');
  const space = ['', 'A', 'B', 'C'][record[1] >> 6];
  // The 32 compatibility flags are written with their bits in reverse order.
  let flags = 0;
  for (let bit = 0, word = ((record[2] << 24) | (record[3] << 16) | (record[4] << 8) | record[5]) >>> 0; bit < 32; bit++) flags = flags * 2 + ((word >>> bit) & 1);
  const constraints = [...record.subarray(6, 12)];
  while (constraints.length && !constraints[constraints.length - 1]) constraints.pop();
  return [
    `hvc1.${space}${record[1] & 31}`,
    flags.toString(16),
    `${record[1] & 32 ? 'H' : 'L'}${record[12]}`,
    ...constraints.map((byte) => byte.toString(16)),
  ].join('.');
}
