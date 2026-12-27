// Does a GIF have more than one frame? convertImage draws only the first,
// and says so. Walks the blocks without decoding any pixels.

import type { ConvertWarning } from '../types.ts';

/** ['animation-lost'] for a GIF with more than one frame, else none. */
export async function lost(source: Blob): Promise<ConvertWarning[]> {
  return (await animated(source)) ? ['animation-lost'] : [];
}

export async function animated(source: Blob): Promise<boolean> {
  const b = new Uint8Array(await source.arrayBuffer());
  let at = 13 + (b[10] & 0x80 ? 3 << ((b[10] & 7) + 1) : 0);
  let frames = 0;
  while (at < b.length && b[at] !== 0x3b) {
    if (b[at] === 0x2c) {
      if (++frames > 1) return true;
      const packed = b[at + 9];
      at += 10 + (packed & 0x80 ? 3 << ((packed & 7) + 1) : 0) + 1; // descriptor, colour table, LZW code size
    } else if (b[at] === 0x21) {
      at += 2;
    } else {
      return false;
    }
    // Data sub-blocks up to the terminator.
    while (at < b.length && b[at]) at += b[at] + 1;
    at++;
  }
  return false;
}
