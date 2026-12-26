# Changelog

## Not released yet

Nothing changes for users of the package. The metadata code moved to a second package of this repository, `edit-metadata`, and is compiled into this one as before: the same exports, types, error codes and lazy loading, and still no dependencies.

## 0.1.1 (2026-12-26)

The same code as 0.1.0. The first version released from GitHub: the workflow stages it on npm and the maintainer approves it.

## 0.1.0 (2026-12-26)

First release.

- `convertImage(file, options)`: WebP, JPEG and PNG output in every browser with `createImageBitmap`. Where the browser cannot write WebP, a lossy WebP (VP8) encoder written in TypeScript runs in a worker; the result is never a file in another format.
- Transparency in WebP, with the alpha channel stored exactly.
- `resize` with `fit: 'inside'`, `'cover'` and `'contain'`. In browsers whose canvas skips pixels when it shrinks, the library's own filter is used.
- `convertImages(files, options)`: several files, one at a time, as an async iterable.
- `metadata: 'strip'`, `'keep'` and `'keep-with-gps'` for EXIF and XMP between JPEG, PNG and WebP.
- `readMetadata`, `editMetadata` and `stripMetadata`: read, change or remove metadata without re-encoding the image.
- `image-recode/react`: `useConvertImage` and `useConvertImages`.
- Errors with a stable `code`; cancelling with an `AbortSignal`; unknown option names are refused.
- ES modules with type declarations. No runtime dependencies.
