// Called when the browser could not open the input as an image. HEIC goes to
// the video decoder, where the browser has one; everything else ends in an
// error that says what the file is.

import { ImageRecodeError } from '../errors.ts';
import { brandsOf } from './brands.ts';

const HEVC = /^(hei[cxms]|hev[cmsx]|mif1|msf1)$/;

/**
 * @param cause what the browser said when it refused the file
 */
export async function openOtherwise(source: Blob, cause: unknown): Promise<ImageBitmap> {
  const head = new Uint8Array(await source.slice(0, 64).arrayBuffer());
  const brands = brandsOf(head);
  if (brands?.some((brand) => /^avi[fs]$/.test(brand))) {
    throw new ImageRecodeError('decode-failed', 'This browser cannot read AVIF, or the file is damaged.', { cause });
  }
  if (brands?.some((brand) => HEVC.test(brand))) {
    const { decodeHeic } = await import('./decode.ts');
    return decodeHeic(new Uint8Array(await source.arrayBuffer()));
  }
  throw new ImageRecodeError('decode-failed', 'The browser could not read this file as an image.', { cause });
}
