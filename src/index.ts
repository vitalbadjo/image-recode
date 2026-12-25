import { ImageRecodeError } from './errors.ts';
import { drawToCanvas, encodeNative } from './native.ts';
import { EXTENSION, MIME, SIGNATURE_BYTES, detectFormat, type ImageFormat } from './signature.ts';

export { ImageRecodeError, type ImageRecodeErrorCode } from './errors.ts';
export type { ImageFormat } from './signature.ts';

/** What to do with EXIF and XMP. Only 'strip' is implemented so far. */
export type MetadataMode = 'strip' | 'keep' | 'keep-with-gps';

interface CommonOptions {
  /** Downscale to this width, keeping the aspect ratio. Never upscales. */
  maxWidth?: number;
  /** Default 'strip'. */
  metadata?: MetadataMode;
  /** Abort the conversion; it then rejects with code 'aborted'. */
  signal?: AbortSignal;
}

interface LossyOptions extends CommonOptions {
  /** 0..100, higher is better. Default 80. */
  quality?: number;
}

export type ConvertOptions =
  | (LossyOptions & { to: 'webp' })
  | (LossyOptions & {
      to: 'jpeg';
      /**
       * JPEG has no transparency: transparent areas are painted with this
       * CSS colour. Default '#ffffff'.
       */
      background?: string;
    })
  | (CommonOptions & { to: 'png' });

export interface ConvertResult {
  /** The converted image; `file.type` always matches the requested format. */
  file: File;
  /** 'native': the browser encoded it. 'own': this library's encoder did. */
  encoder: 'native' | 'own';
}

/** Largest side the WebP format can store. */
const WEBP_MAX_SIDE = 16383;

function outputName(source: Blob, format: ImageFormat): string {
  const name = 'name' in source && typeof source.name === 'string' ? source.name : '';
  const base = name.replace(/\.[^./\\]+$/, '') || 'image';
  return `${base}.${EXTENSION[format]}`;
}

function checkOptions(options: ConvertOptions): void {
  if (!options || !(options.to in MIME)) {
    throw new ImageRecodeError('invalid-options', "`to` must be 'webp', 'jpeg' or 'png'.");
  }
  const quality = 'quality' in options ? options.quality : undefined;
  if (quality !== undefined && !(quality >= 0 && quality <= 100)) {
    throw new ImageRecodeError('invalid-options', '`quality` must be a number from 0 to 100.');
  }
  const background = 'background' in options ? options.background : undefined;
  if (background !== undefined) {
    if (options.to !== 'jpeg') {
      throw new ImageRecodeError('invalid-options', "`background` only applies to `to: 'jpeg'`.");
    }
    if (typeof background !== 'string' || !background.trim()) {
      throw new ImageRecodeError('invalid-options', '`background` must be a CSS colour string.');
    }
  }
  const { maxWidth } = options;
  if (maxWidth !== undefined && !(Number.isInteger(maxWidth) && maxWidth > 0)) {
    throw new ImageRecodeError('invalid-options', '`maxWidth` must be a positive integer.');
  }
  const metadata = options.metadata ?? 'strip';
  if (metadata !== 'strip') {
    if (metadata !== 'keep' && metadata !== 'keep-with-gps') {
      throw new ImageRecodeError('invalid-options', "`metadata` must be 'strip', 'keep' or 'keep-with-gps'.");
    }
    throw new ImageRecodeError(
      'metadata-unsupported',
      `metadata: '${metadata}' is not implemented yet; only 'strip' works in this version.`,
    );
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new ImageRecodeError('aborted', 'The conversion was aborted.', { cause: signal.reason });
  }
}

/**
 * Convert an image to WebP, JPEG or PNG in the browser.
 *
 * The browser decodes the input and encodes the result whenever it can. When
 * it cannot write the requested format (Safari returns PNG when asked for
 * WebP), a small encoder is loaded on demand and does it instead. Either way
 * the result is in the format you asked for, or the promise rejects with an
 * `ImageRecodeError`.
 */
export async function convertImage(source: Blob, options: ConvertOptions): Promise<ConvertResult> {
  checkOptions(options);
  const { to, signal } = options;
  const quality = 'quality' in options && options.quality !== undefined ? options.quality : 80;
  throwIfAborted(signal);

  const background = to === 'jpeg' ? (('background' in options && options.background) || '#ffffff') : undefined;
  const surface = await drawToCanvas(source, options.maxWidth, background);
  throwIfAborted(signal);

  const name = outputName(source, to);
  const blob = await encodeNative(surface, MIME[to], to === 'png' ? undefined : quality / 100);
  throwIfAborted(signal);
  if (blob) {
    const head = new Uint8Array(await blob.slice(0, SIGNATURE_BYTES).arrayBuffer());
    if (detectFormat(head) === to) {
      return { file: new File([blob], name, { type: MIME[to] }), encoder: 'native' };
    }
  }

  if (to !== 'webp') {
    throw new ImageRecodeError('encode-failed', `This browser could not encode ${MIME[to]}.`);
  }

  // The browser cannot write WebP: use our own encoder.
  const { width, height } = surface;
  if (width > WEBP_MAX_SIDE || height > WEBP_MAX_SIDE) {
    throw new ImageRecodeError(
      'too-large',
      `WebP stores at most ${WEBP_MAX_SIDE} pixels per side; this image is ${width}x${height}. Set maxWidth.`,
    );
  }
  let pixels: Uint8ClampedArray;
  try {
    pixels = surface.context.getImageData(0, 0, width, height).data;
  } catch (cause) {
    throw new ImageRecodeError('too-large', 'The browser could not read the pixels of this image.', {
      cause,
    });
  }
  throwIfAborted(signal);

  const { encodeOffThread } = await import('./webp/client.ts');
  const bytes = await encodeOffThread(pixels, width, height, quality, signal);
  if (detectFormat(bytes) !== 'webp') {
    throw new ImageRecodeError('encode-failed', 'The WebP encoder produced an invalid file.');
  }
  return { file: new File([bytes as Uint8Array<ArrayBuffer>], name, { type: MIME.webp }), encoder: 'own' };
}
