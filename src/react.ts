// React binding: `import { useConvertImage } from 'image-recode/react'`.

import { useEffect, useRef, useState } from 'react';
import { createConversion, IDLE, type Conversion, type ConversionState } from './conversion.ts';

export type { ConvertStatus } from './conversion.ts';

export interface UseConvertImage extends ConversionState {
  /**
   * Convert an image. A conversion that is still running is cancelled first.
   * Never rejects: resolves with the result, or with `undefined` when the
   * conversion failed (see `error`), was cancelled or was replaced by a newer one.
   * The function is the same on every render.
   */
  convert: Conversion['convert'];
  /** Stop the running conversion; `status` goes back to 'idle'. The same function on every render. */
  cancel: Conversion['cancel'];
}

/**
 * Convert one image at a time and follow it in the component:
 *
 *     const { convert, cancel, status, result, error } = useConvertImage();
 *     <input type="file" onChange={(e) => convert(e.target.files[0], { to: 'webp', resize: { width: 1600 } })} />
 *
 * Nothing runs until `convert` is called, so options written inline in the
 * component never start a conversion on their own. Leaving the page (unmount)
 * cancels the running conversion.
 */
export function useConvertImage(): UseConvertImage {
  const [state, setState] = useState<ConversionState>(IDLE);
  const mounted = useRef(true);
  const conversion = useRef<Conversion>(undefined);
  conversion.current ??= createConversion((next) => {
    if (mounted.current) setState(next);
  });
  const { convert, cancel } = conversion.current;
  useEffect(() => {
    mounted.current = true; // development mode mounts twice
    return () => {
      mounted.current = false;
      cancel();
    };
  }, [cancel]);
  return { ...state, convert, cancel };
}
