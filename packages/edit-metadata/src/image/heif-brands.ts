// The brands of an ISO media file (ISO/IEC 14496-12, 'ftyp'). Kept apart from
// the container reader: image-recode needs this much for any file the browser
// could not open, the reader only for HEIC and AVIF.

/** Latin-1 text of `length` bytes from `at`. */
export const text = (bytes: Uint8Array, at: number, length: number): string => String.fromCharCode(...bytes.subarray(at, at + length));

/** Whether the file starts like an ISO media file, and its brands if so. */
export function brandsOf(head: Uint8Array): string[] | undefined {
  if (head.length < 12 || text(head, 4, 4) !== 'ftyp') return undefined;
  const brands = [text(head, 8, 4)];
  const end = Math.min(head.length, ((head[2] << 8) | head[3]) + (head[0] || head[1] ? 1e9 : 0));
  for (let at = 16; at + 4 <= end; at += 4) brands.push(text(head, at, 4));
  return brands;
}
