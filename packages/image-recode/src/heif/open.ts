// Called when the browser could not open the input as an image. An SVG is
// drawn through an <img>; HEIC goes to the video decoder, where the browser
// has one; everything else ends in an error that says what the file is.

import { ImageRecodeError } from '../errors.ts';
import type { ConvertWarning, ResizeOptions } from '../types.ts';
import { brandsOf } from './brands.ts';

const HEVC = /^(hei[cxms]|hev[cmsx]|mif1|msf1)$/;

/**
 * @param cause what the browser said when it refused the file
 * @param resize an SVG is drawn at the size of the result
 * @param notes warnings of the conversion; an SVG may add to them
 */
export async function openOtherwise(source: Blob, cause: unknown, resize: ResizeOptions | undefined, notes: ConvertWarning[]): Promise<ImageBitmap> {
  const head = new Uint8Array(await source.slice(0, 64).arrayBuffer());
  // SVG by its type; without one, by a start that is XML: the SVG code then looks at the root element.
  const typed = /svg/.test(source.type);
  if (typed || /^(\xef\xbb\xbf)?\s*<(\?xml|!--|!doctype|svg)/i.test(String.fromCharCode(...head))) {
    return (await import('../svg/open.ts')).openSvg(source, typed, resize, notes, cause);
  }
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
