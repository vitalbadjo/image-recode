# Changelog

## 0.1.1 (2026-12-26)

The same code as 0.1.0. The first version released from GitHub: the workflow stages it on npm and the maintainer approves it.

## 0.1.0 (2026-12-26)

First version: the image entry, `edit-metadata/image`.

- `readMetadata`, `editMetadata` and `stripMetadata` for JPEG, PNG and WebP, as in `image-recode` 0.1.1: the same code, moved here.
- `inspectMetadata(file)`: the format, the fields and whether the file can be edited, without throwing on a file of another format or a damaged one.
- `MetadataError` with five codes: `unsupported-format`, `unsupported-field`, `invalid-value`, `damaged`, `too-large`.
- Content Credentials (C2PA): `inspectMetadata` says when a file carries them, and `editMetadata` warns with `content-credentials-broken` when an edit has made their signature invalid.
- ES modules with type declarations. No dependencies. Works in a browser, in a worker and in Node.
