# Contributing

Thanks for your interest. This is a small library with one maintainer, so a few rules keep it manageable.

## Reporting a bug

Open an issue with:

- the browser and its version, and the operating system;
- the version of `image-recode`;
- the options you passed and what you got: the error `code`, or what is wrong with the file;
- a sample image that shows the problem, if the image matters. Do not attach personal photos: a photo carries the place and time it was taken. A generated or stock image that fails the same way is best.

`npm run manual` serves a page that runs the library's checks in your browser; its results are useful in a report.

## Proposing a change

- **Small fixes** (a bug, a typo, a wrong sentence in the README): open a pull request straight away.
- **New options, new formats and anything that changes the public API**: open an issue first, so we can agree on the shape before you write code.

## Pull requests

1. Fork the repository and make a branch from `main`.
2. One change per pull request.
3. Add a test for every fix: it should fail without your change.
4. Run the checks before you push:

   ```sh
   npm run lint
   npm test
   npm run typecheck
   npm run size
   ```

   Run them in the root of the repository: they cover both packages, `packages/image-recode` and `packages/edit-metadata`. The metadata code lives in `edit-metadata` and is compiled into `image-recode`, so a change there has to keep the tests of both green.

   `npm run size` fails if the core of `image-recode` grows past its budget. The budget is part of the library's promise; a change that needs more room has to say so in its issue. It also fails if a README is longer than 60 KB: npm cuts it at 64 KB. Keep the README short and put measurements and details in `docs/`, with full links to github.com, because the README is also the page on npm.
5. For a change to the WebP encoder, add the output of `npm run bench -- path/to/images 50 75 90` before and after the change.

Codec tests need `cwebp` and `dwebp` on `PATH`, metadata tests need Python with Pillow and `webpmux`, the AVIF encoder tests need `dav1d`. Tests whose tools are missing are skipped, so install them when you touch that code.

The AVIF encoder (`to: 'avif'`) is written in C in `packages/image-recode/src/avif/c` and kept built in `src/avif/wasm.ts`, so neither the tests nor users need a compiler. After a change to the C code, rebuild it with `npm run build:avif` in `packages/image-recode` and commit both. That needs LLVM with `wasm-ld` (on macOS: `brew install llvm lld`; `LLVM_BIN` and `LLD_BIN` point the script elsewhere); `wasm-opt` comes from the `binaryen` dev dependency. The same sources give the same bytes. Its tables are taken from the AV1 specification by `scripts/av1-tables.mjs`.

## Rules for the code

- **No runtime dependencies.** The package ships only its own code.
- **Do not copy or translate code from libwebp, libaom or any other encoder or decoder**, whatever its licence. Work from the public specifications ([RFC 6386](https://www.rfc-editor.org/rfc/rfc6386), [RFC 9649](https://www.rfc-editor.org/rfc/rfc9649), the [AV1](https://aomediacodec.github.io/av1-spec/) and [AVIF](https://aomediacodec.github.io/av1-avif/) specifications, the EXIF, XMP and container specifications) and name the section your code follows in a comment.
- Send only code that you have the right to give under this project's licence (MIT). By opening a pull request you agree that your contribution is published under it.
- TypeScript without `any`.

## Decisions

The maintainer decides what is merged and when. A change can be correct and still be declined, for example because it does not fit the size budget or the scope of the library.
