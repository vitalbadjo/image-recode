# Changelog

## 0.4.0 (2026-12-27)

- New entry `edit-metadata/pdf`: `readMetadata`, `editMetadata`, `stripMetadata`, `listMetadata` and `inspectMetadata` for PDF, with its own `MetadataError` and the codes `encrypted`, `signed` and `xfa-form`. Fields: title, author, subject, keywords, creator, producer, createdAt, modifiedAt, in Info and XMP together. A PDF/A-4 file gets them in XMP only, and loses its Info dictionary, which PDF/A-4 forbids.
- A changed PDF is written again from the objects its catalog reaches, under their own numbers: earlier versions are left out, the table is written in runs, object streams are packed again. Page content is copied byte for byte, and the new file is read back before it is given out.
- `stripMetadata` removes Info, XMP everywhere, PieceInfo, LastModified, thumbnails, metadata inside JPEG pictures, layer CreatorInfo and what imported pages say about their source, and gives the file a new ID; comments, attachments and the PDF/A and PDF/UA marks stay, comment authors go with `{ commentNames: true }`. PDF/A files stayed valid after it (veraPDF 1.28, 13 openly available files); a PDF/UA file needs its `title` set again afterwards, as PDF/UA requires one.

## 0.3.0 (2026-12-27)

- JPEG with more than one picture (MPF: HDR gain maps, second views): `stripMetadata` and `listMetadata` reach the pictures after the first, whose GPS stayed before. Their metadata becomes empty comments of the same length. XMP of an HDR gain map keeps only its own properties, so HDR photos stay HDR. A changed or removed place goes from every picture. A damaged index is `damaged` for `stripMetadata` and an entry in `listMetadata`.
- HEIC and AVIF: `readMetadata`, `editMetadata`, `stripMetadata`, `listMetadata` and `inspectMetadata` work on them. `stripMetadata` keeps the length of the file and every offset in it, and keeps the XMP of auxiliary pictures, so HDR photos stay HDR. `editMetadata` adds the new blocks at the end; `orientation` cannot be edited. Content Credentials in a `uuid` box are found and removed. `inspectMetadata().format` can be `'heic'` or `'avif'`; the type `MetadataFormat` names all five.

## 0.2.0 (2026-12-27)

- `listMetadata(file)`: every piece of metadata in a JPEG, PNG or WebP file, one entry `{ source, name, value?, size }` each, in file order. EXIF tags (camera, lens, serial numbers, owner, author, dates, exposure, place, `UserComment` in UTF-16 too, the thumbnail, `MakerNote`), XMP properties, IPTC data sets, PNG texts (`tEXt`, `zTXt`, `iTXt`, compressed ones unpacked up to 8 MB each and 32 MB per file, so the prompts of image generators show), comments, Content Credentials, unknown blocks and data after the end of the image. Damaged metadata is listed without a value, not thrown.
- What `stripMetadata` removes is all in the list, and after `stripMetadata` only the orientation is: checked on every sample and on 3000 files damaged at random.
- `editMetadata`: an edit that changes nothing returns the file with the same bytes, also in WebP, which was rebuilt before, and warns `content-credentials-broken` only when the bytes changed.

## 0.1.1 (2026-12-26)

The same code as 0.1.0. The first version released from GitHub: the workflow stages it on npm and the maintainer approves it.

## 0.1.0 (2026-12-26)

First version: the image entry, `edit-metadata/image`.

- `readMetadata`, `editMetadata` and `stripMetadata` for JPEG, PNG and WebP, as in `image-recode` 0.1.1: the same code, moved here.
- `inspectMetadata(file)`: the format, the fields and whether the file can be edited, without throwing on a file of another format or a damaged one.
- `MetadataError` with five codes: `unsupported-format`, `unsupported-field`, `invalid-value`, `damaged`, `too-large`.
- Content Credentials (C2PA): `inspectMetadata` says when a file carries them, and `editMetadata` warns with `content-credentials-broken` when an edit has made their signature invalid.
- ES modules with type declarations. No dependencies. Works in a browser, in a worker and in Node.
