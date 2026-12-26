// React binding: `import { useConvertImage } from 'image-recode/react'`.

import { useEffect, useRef, useState } from 'react';
import {
  createBatch,
  createConversion,
  IDLE,
  IDLE_BATCH,
  type Batch,
  type BatchState,
  type Conversion,
  type ConversionState,
} from './conversion.ts';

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
  return useBound(createConversion, IDLE);
}

export interface UseConvertImages<S extends Blob = File> extends BatchState<S> {
  /**
   * Convert several images with the same options, one at a time and in the
   * order given. A batch that is still running is cancelled first. Never
   * rejects: resolves with the items when every file was tried, or with
   * `undefined` when the batch could not run (see `error`), was cancelled or
   * was replaced. The function is the same on every render.
   */
  convert: Batch<S>['convert'];
  /** Stop the running batch. Files already converted stay in `items`; `status` goes back to 'idle'. */
  cancel: Batch<S>['cancel'];
}

/**
 * Convert several images and follow the progress in the component:
 *
 *     const { convert, cancel, status, items, done, total } = useConvertImages();
 *     <input type="file" multiple onChange={(e) => convert(e.target.files, { to: 'webp', resize: { width: 1600 } })} />
 *
 * `items` grows as the files are finished, in the order given; a file that
 * failed has `error` in its item and the others go on. `item.source` is a
 * `File`, as a file input gives; for other inputs write `useConvertImages<Blob>()`. Nothing runs until
 * `convert` is called, and leaving the page (unmount) cancels the batch.
 */
export function useConvertImages<S extends Blob = File>(): UseConvertImages<S> {
  return useBound<BatchState<S>, Batch<S>>(createBatch, IDLE_BATCH);
}

/** Keep one conversion or batch for the life of the component and render its state. */
function useBound<S, B extends { convert: unknown; cancel(): void; state(): S }>(
  create: (notify: (state: S) => void) => B,
  idle: S,
): S & Pick<B, 'convert' | 'cancel'> {
  const [state, setState] = useState<S>(idle);
  const mounted = useRef(true);
  const bound = useRef<B>(undefined);
  bound.current ??= create((next) => {
    if (mounted.current) setState(next);
  });
  const { convert, cancel, state: current } = bound.current;
  useEffect(() => {
    // React runs this again after it has run the cleanup below without
    // removing the component: StrictMode in development, <Activity>, Fast
    // Refresh. The cancel made there was not rendered, so take the state now.
    mounted.current = true;
    setState(current());
    return () => {
      mounted.current = false;
      cancel();
    };
  }, [cancel, current]);
  return { ...state, convert, cancel };
}
