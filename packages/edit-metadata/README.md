# edit-metadata

Read, change and remove the metadata of a file without re-encoding it. The first entry is for images: JPEG, PNG and WebP.

```js
import { inspectMetadata, editMetadata, stripMetadata } from 'edit-metadata/image';

const seen = await inspectMetadata(file);
// { format: 'jpeg', editable: true, fields: { author: 'Ada', location: { … } }, contentCredentials: false }

const { file: edited } = await editMetadata(file, { author: 'Ada Lovelace', location: null });
const { file: clean } = await stripMetadata(file);
```

- **The picture is not touched.** The compressed image is copied byte for byte; only the metadata blocks change.
- **Old values do not stay behind.** A changed field is updated in EXIF and XMP and removed from IPTC, and the bytes it used inside the EXIF block are overwritten with zeros.
- **No dependencies**, TypeScript types included, MIT.
- **Browser, worker and Node.** It needs `Blob`, `File`, `TextEncoder` and `TextDecoder`, nothing from the DOM.

```sh
npm install edit-metadata
```

The code is the metadata part of [`image-recode`](https://github.com/vitalbadjo/image-recode#readme) 0.1.1, moved here; `image-recode` is built from the same files.

Each kind of file has its own entry, so that an application ships only the code for the files it handles. `edit-metadata/image` is the only one so far.

## The functions

| Function | Returns | |
| --- | --- | --- |
| `readMetadata(file)` | the fields | Rejects for a file that is not JPEG, PNG or WebP. Damaged metadata is not an error: what cannot be read is left out |
| `editMetadata(file, edit)` | `{ file, warnings }` | The same format, name and compressed image. A value sets a field, `null` removes it, a key you leave out is not touched |
| `stripMetadata(file)` | `{ file }` | The same format, name and compressed image, no metadata |
| `inspectMetadata(file)` | `{ format, editable, reason?, fields, contentCredentials }` | Does not reject for a file of another format or a damaged one |

`file` is a `File` or a `Blob`. The format is told from the first bytes of the file, not from its name or type.

### Fields

| Field | Value | Where it is written |
| --- | --- | --- |
| `author` | string | EXIF `Artist`, XMP `dc:creator` |
| `description` | string | EXIF `ImageDescription`, XMP `dc:description` |
| `copyright` | string | EXIF `Copyright`, XMP `dc:rights` |
| `takenAt` | `'2024-05-06T07:08:09+02:00'` | EXIF `DateTimeOriginal`, `OffsetTimeOriginal`, `SubSecTimeOriginal`; XMP `exif:DateTimeOriginal`, `photoshop:DateCreated` |
| `location` | `{ latitude, longitude, altitude? }` | EXIF GPS directory, XMP `exif:GPS…` |
| `orientation` | 1..8 | EXIF `Orientation`, XMP `tiff:Orientation`. JPEG and PNG only |

- **Reading:** EXIF wins. XMP is used for a field that EXIF does not have.
- **Writing:** always to EXIF, and to XMP if the file already has an XMP packet. XMP is never created.
- **IPTC (JPEG)** is not written, but a changed field is removed from the IPTC record.
- **`location`** replaces the previous place entirely: the GPS directory, every place property in XMP, the IPTC city, state and country, and the camera's `MakerNote`, which often repeats the position.
- **`takenAt` is a string, not a `Date`:** EXIF stores the wall-clock time and the UTC offset separately, and a `Date` would lose the first.
- **What `readMetadata` returns can be given back to `editMetadata` as it is.**
- **`orientation` is refused for WebP** (`unsupported-field`): Safari turns a WebP by its EXIF tag and Chrome does not, so the same file would look different depending on who opens it.

The rules in full, with what is and is not handled, are in the [README of image-recode](https://github.com/vitalbadjo/image-recode#editing-metadata): the code is the same.

### inspectMetadata

For a file picker: look at the file first, then decide whether to show a form.

```js
const { format, editable, reason, fields, contentCredentials } = await inspectMetadata(file);
if (!editable) show(reason === 'unsupported-format' ? 'Only JPEG, PNG and WebP.' : 'This file cannot be edited safely.');
```

| Property | |
| --- | --- |
| `format` | `'jpeg'`, `'png'`, `'webp'`, or `null` for anything else |
| `editable` | Whether `editMetadata` accepts the file. It is found out by a trial edit that is thrown away |
| `reason` | Only when `editable` is false: `'unsupported-format'`, `'damaged'` or `'too-large'` |
| `fields` | What `readMetadata` gives; `{}` when nothing can be read |
| `contentCredentials` | The file carries Content Credentials, see below |

`editable` is about the file, not about every field. Two edits can still be refused in a file that is editable: `orientation` in a WebP, and `location` in a JPEG whose extended XMP names a place.

Something that is not a `File` or a `Blob` is a mistake in the calling code, not a damaged file: it rejects with `invalid-value` here as well.

### Content Credentials (C2PA)

Some cameras and editors sign a picture: the file carries a record of where it comes from, and the signature covers the bytes of the file. Any edit of the metadata makes that signature invalid, and a viewer that checks it will say the file was altered.

- `inspectMetadata` reports `contentCredentials: true`, so you can warn before the edit.
- `editMetadata` returns `warnings: ['content-credentials-broken']` when it changed such a file. The record itself is left in the file.
- `stripMetadata` removes the record with the rest of the metadata.

The record is only found, not read or verified: a JUMBF box labelled `c2pa` in a JPEG, a `caBX` chunk in a PNG, a `C2PA` chunk in a WebP. This has been tested on files built by hand to the layout in the C2PA specification, not yet on files signed by a camera or an editor.

### stripMetadata

Removes EXIF, XMP, IPTC, comments, text chunks and unknown blocks. What the picture needs to look the same stays: the colour profile and, if the file is stored turned, a 26-byte EXIF block with the orientation alone. The table of what goes and what stays in each format is in the [README of image-recode](https://github.com/vitalbadjo/image-recode#removing-all-metadata).

## Errors

The functions reject with a `MetadataError` whose `code` is one of:

| Code | When |
| --- | --- |
| `unsupported-format` | The file is not JPEG, PNG or WebP |
| `unsupported-field` | A field the library does not know, or `orientation` in a WebP |
| `invalid-value` | A value of the wrong kind or out of range; something that is not a `File` or a `Blob` |
| `damaged` | The file or its metadata is damaged, or stored in a way that cannot be edited safely: a WebP cut short, a broken EXIF block, a PNG that keeps metadata in text chunks, a JPEG with a place in its extended XMP when `location` is edited |
| `too-large` | The block would not fit into a JPEG segment (64 KB), or the XMP packet is larger than 256 KB |

```js
import { MetadataError } from 'edit-metadata/image';

try {
  await editMetadata(file, { author: 'Ada' });
} catch (error) {
  if (error instanceof MetadataError && error.code === 'damaged') { /* … */ }
}
```

## Size

Minified and gzipped (`npm run size`). A bundler leaves out what you do not import.

| You import | Size |
| --- | --- |
| Everything | 10.32 KB |
| `readMetadata` alone | 4.45 KB |
| `editMetadata` alone | 9.13 KB |
| `stripMetadata` alone | 4.56 KB |
| `inspectMetadata` alone | 9.11 KB |

## Where it runs

ES modules with type declarations. The type check of this package runs without the DOM library, and its tests run in Node. `npm run manual` (in this folder, or `npm run manual:metadata` in the root of the repository) serves a page that runs the same functions in the browser in front of you, on the page and in a worker.

Not handled: HEIC and AVIF, video, PDF. IPTC is read and written in no format; in JPEG its old values are removed.

## Tests

```sh
npm test
```

The tests here cover what this package adds: the public functions on `File` and `Blob`, the five error codes, `inspectMetadata` on 3000 files damaged at random, Content Credentials. How fields are read, edited and removed byte by byte is covered by the tests of `image-recode`, which runs the same files through Pillow and `webpmux`.

## Licence

MIT
