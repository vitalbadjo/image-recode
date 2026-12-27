# edit-metadata

Read, change and remove the metadata of a file without re-encoding it. Two entries: `edit-metadata/image` for JPEG, PNG, WebP, HEIC and AVIF, and `edit-metadata/pdf` for PDF.

```js
import { inspectMetadata, listMetadata, editMetadata, stripMetadata } from 'edit-metadata/image';

const seen = await inspectMetadata(file);
// { format: 'jpeg', editable: true, fields: { author: 'Ada', location: { … } }, contentCredentials: false }

const entries = await listMetadata(file);
// [{ source: 'exif', name: 'Make', value: 'Canon', size: 6 }, { source: 'png-text', name: 'parameters', value: 'a lighthouse…', size: 412 }, …]

const { file: edited } = await editMetadata(file, { author: 'Ada Lovelace', location: null });
const { file: clean } = await stripMetadata(file);
```

- **The picture is not touched.** The compressed image is copied byte for byte; only the metadata blocks change.
- **Old values do not stay behind.** A changed field is updated in EXIF and XMP and removed from IPTC, and the bytes it used inside the EXIF block are overwritten with zeros.
- **No dependencies**, TypeScript types included, MIT.
- **Browser, worker and Node.** It needs `Blob`, `File`, `TextEncoder` and `TextDecoder`, nothing from the DOM; `listMetadata` also uses `DecompressionStream` for compressed PNG texts, and lists them without a value where it is missing.

```sh
npm install edit-metadata
```

The code is the metadata part of [`image-recode`](https://github.com/vitalbadjo/image-recode#readme) 0.1.1, moved here; `image-recode` is built from the same files.

Each kind of file has its own entry, so that an application ships only the code for the files it handles. `edit-metadata/image` is the only one so far.

## The functions

| Function | Returns | |
| --- | --- | --- |
| `readMetadata(file)` | the fields | Rejects for a file that is not JPEG, PNG, WebP, HEIC or AVIF. Damaged metadata is not an error: what cannot be read is left out |
| `editMetadata(file, edit)` | `{ file, warnings }` | The same format, name and compressed image. A value sets a field, `null` removes it, a key you leave out is not touched |
| `stripMetadata(file)` | `{ file }` | The same format, name and compressed image, no metadata |
| `inspectMetadata(file)` | `{ format, editable, reason?, fields, contentCredentials }` | Does not reject for a file of another format or a damaged one |
| `listMetadata(file)` | `[{ source, name, value?, size }]` | Everything that is there, one entry each. Rejects for a file of another format; damaged metadata is listed without a value |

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
- **`orientation` is refused for HEIC and AVIF** too: browsers turn these pictures by the rotation stored with the picture (`irot`, `imir`), not by EXIF. Giving back the value `readMetadata` read is not an error.

### HEIC and AVIF

The picture data is never moved by `stripMetadata` and never rewritten by either function.

- **`stripMetadata`** sets the bytes of EXIF and XMP to zero and removes their entries from the `meta` box; a `free` box fills what the `meta` box no longer needs, so the file keeps its length and every offset in it. Boxes at the top of the file that are not part of the picture (Content Credentials in a `uuid` box, `sefd` of Samsung phones, any box this library does not know) become `free` boxes filled with zeros. Kept: the XMP of an auxiliary picture, which says how to use an HDR gain map or a depth map, so an HDR photo stays HDR.
- **`editMetadata`** writes the new EXIF and XMP to a new `mdat` box at the end of the file and sets the old bytes to zero. A file without EXIF gets a new EXIF item; its `meta` box grows, and the picture data after it moves with its offsets. Refused (`damaged`) for a file with a `moov` box, whose own offsets would then be wrong, and for one whose last box has no size.
- Refused (`damaged`) as well: metadata stored over the bytes of a picture, picture data stored inside the `meta` box, and more than one EXIF or XMP block for the picture when editing.
- Checked on 20 photos from iPhones and 6 AVIF files written by macOS: the same pixels in ImageIO after each change, nothing left for `listMetadata` after `stripMetadata`, and the HDR gain map still found by ImageIO.

The rules in full, with what is and is not handled, are in the [documentation of image-recode](https://github.com/vitalbadjo/image-recode/blob/main/docs/metadata.md#editing-metadata): the code is the same.

### JPEG with more than one picture

HDR photos keep a gain map after the main picture, some cameras a second view; a multi-picture index (MPF) says where. `stripMetadata` cleans those pictures too: their EXIF, XMP, comments and other application segments become empty comments of the same length, so the index stays right; APP2 and APP14 stay. XMP that describes an HDR gain map keeps those properties and nothing else (`hdrgm`, `HDRGainMap`, and Apple's `apdi` description of the auxiliary picture), so an HDR photo stays HDR. `editMetadata` with `location` removes the place from the other pictures as well. An index that points outside the file or not at a picture: `stripMetadata` refuses with `damaged`, and `listMetadata` lists a `Damaged multi-picture index` entry, so the file never looks clean.

### listMetadata

For a "what does this file give away" screen: all the metadata, not only the fields `editMetadata` can change.

| Property | |
| --- | --- |
| `source` | `'exif'`, `'xmp'`, `'iptc'`, `'png-text'`, `'comment'`, `'content-credentials'` or `'other'` (unknown blocks, the PNG `tIME` chunk, Photoshop resources, data after the end of the image) |
| `name` | The name the format gives it: the EXIF tag (`Make`, `BodySerialNumber`, `GPSLatitude`; `Tag 0xa500` for one without a name here), the XMP property (`dc:creator`), the IPTC data set (`By-line`), the PNG keyword (`parameters`, `prompt`, `workflow`), the chunk type |
| `value` | Text. Numbers as text, rationals as `1/250` or `2.8`, `GPSLatitude` and `GPSLongitude` in degrees (negative to the south and west), `UserComment` decoded from ASCII or UTF-16. Missing for binary data (`MakerNote`, the thumbnail, Content Credentials) and for what cannot be read |
| `size` | Bytes the value takes in the file |

- **The promise:** what `stripMetadata` removes is all in the list, and in the list of the file `stripMetadata` returns there is nothing but `Orientation`, when the picture is stored turned. What `stripMetadata` keeps (the colour profile, the JFIF header, the multi-picture index) is not listed.
- **Damaged metadata is not an error:** an EXIF block that cannot be read is one entry `{ source: 'exif', name: 'EXIF', size }`, a tag whose value lies outside the block has no value.
- **Compressed PNG texts** are unpacked up to 8 MB each and 32 MB per file; a larger one (a zlib bomb) is listed without a value. XMP stored in a PNG text and the "Raw profile type" texts of ImageMagick are listed as XMP, EXIF and IPTC.
- **Not looked into:** the colour profile, the JFIF thumbnail inside the JFIF header, the contents of `MakerNote` and of Content Credentials, a thumbnail's own metadata, and EXIF tags inside the TIFF thumbnail directory other than its size.

### inspectMetadata

For a file picker: look at the file first, then decide whether to show a form.

```js
const { format, editable, reason, fields, contentCredentials } = await inspectMetadata(file);
if (!editable) show(reason === 'unsupported-format' ? 'Only JPEG, PNG, WebP, HEIC and AVIF.' : 'This file cannot be edited safely.');
```

| Property | |
| --- | --- |
| `format` | `'jpeg'`, `'png'`, `'webp'`, `'heic'`, `'avif'`, or `null` for anything else |
| `editable` | Whether `editMetadata` accepts the file. It is found out by a trial edit that is thrown away |
| `reason` | Only when `editable` is false: `'unsupported-format'`, `'damaged'` or `'too-large'` |
| `fields` | What `readMetadata` gives; `{}` when nothing can be read |
| `contentCredentials` | The file carries Content Credentials, see below |

`editable` is about the file, not about every field. Two edits can still be refused in a file that is editable: `orientation` in a WebP, and `location` in a JPEG whose extended XMP names a place.

Something that is not a `File` or a `Blob` is a mistake in the calling code, not a damaged file: it rejects with `invalid-value` here as well.

### Content Credentials (C2PA)

Some cameras and editors sign a picture: the file carries a record of where it comes from, and the signature covers the bytes of the file. Any edit of the metadata makes that signature invalid, and a viewer that checks it will say the file was altered.

- `inspectMetadata` reports `contentCredentials: true`, so you can warn before the edit.
- `editMetadata` returns `warnings: ['content-credentials-broken']` when it changed the bytes of such a file. An edit that changes nothing returns the file with the same bytes and no warning. The record itself is left in the file.
- `stripMetadata` removes the record with the rest of the metadata.

The record is only found, not read or verified: a JUMBF box labelled `c2pa` in a JPEG, a `caBX` chunk in a PNG, a `C2PA` chunk in a WebP, a `uuid` box with the C2PA identifier in a HEIC or AVIF. This has been tested on files built by hand to the layout in the C2PA specification, not yet on files signed by a camera or an editor.

### stripMetadata

Removes EXIF, XMP, IPTC, comments, text chunks and unknown blocks. What the picture needs to look the same stays: the colour profile and, if the file is stored turned, a 26-byte EXIF block with the orientation alone. The table of what goes and what stays in each format is in the [README of image-recode](https://github.com/vitalbadjo/image-recode#removing-all-metadata).

## PDF

```js
import { readMetadata, editMetadata, stripMetadata, listMetadata, inspectMetadata, MetadataError } from 'edit-metadata/pdf';

await editMetadata(file, { title: 'Report', author: null, modifiedAt: '2024-05-06T07:08:09+02:00' });
const { file: clean } = await stripMetadata(file); // or stripMetadata(file, { commentNames: true })
```

The same five functions, with their own fields and their own `MetadataError`.

- **Fields:** `title`, `author`, `subject`, `keywords`, `creator` (the program that made the document), `producer` (the program that wrote the PDF), `createdAt`, `modifiedAt`. `editMetadata` writes them both to the Info dictionary and to the document's XMP, and `readMetadata` gives Info first, then XMP. PDF/A-4 allows no Info dictionary: in such a file every field goes to XMP and Info is removed.
- **The file is written again** from the objects the catalog reaches, under their own numbers. What earlier versions of the document held (a PDF changed in place keeps them) is left out, and `editMetadata` warns `earlier-versions-removed`. The table lists the numbers in runs, so rare numbers do not make the file grow. A file that packed its objects into object streams gets them packed again. What pages draw, fonts and pictures are copied byte for byte. An edit that changes nothing gives the same bytes back.
- **`stripMetadata` removes** the Info dictionary, the XMP of every object, what editing programs keep for themselves (`PieceInfo`, `LastModified`), page thumbnails, EXIF, XMP and comments inside JPEG pictures, who made the layers (`CreatorInfo`), what pages taken from other PDFs say about them (their file name and Info), and earlier versions. The file gets a new `/ID`. **It keeps** comments, attachments and the PDF/A and PDF/UA marks a file carries. After `stripMetadata` PDF/A files stayed valid: checked with veraPDF 1.28 on 13 openly available files. A PDF/UA file needs a document title, which `stripMetadata` removes: set `title` again with `editMetadata` afterwards, or the file no longer meets PDF/UA although its mark stays. The names of comment authors go only with `{ commentNames: true }`.
- **`listMetadata`** shows all of that, one entry `{ source, name, value?, size }` each: `info`, `xmp`, `application-data`, `thumbnail`, `picture`, `layer`, `imported-page`, `earlier-versions`, `comment-author`, `attachment`, `conformance`. After `stripMetadata` only `attachment`, `conformance` and, without `commentNames`, `comment-author` are left.
- **Read back before it is given out.** The new file is opened again: the pages are all there, as many as before, drawing the same bytes, the fields are what was asked, and after `stripMetadata` nothing but what it keeps is listed. If not, `damaged` is thrown, not a file.
- **Refused:** an encrypted file (`encrypted`, also for reading), a signed one (`signed`: a signature field with a value, or DocMDP and usage-rights signatures; an empty signature field does not count), one with an XFA form (`xfa-form`), a damaged one or one without pages (`damaged`). A table that points at the wrong places is read the way viewers read it, by finding the objects in the file.
- **Limits:** files up to 128 MB, 32 MB unpacked per stream and 128 MB in all, nesting 100 deep, 2 million objects, 1000 versions, 100 000 pages. Past them: `too-large`.
- **Needs** `DecompressionStream` and `CompressionStream` (every current browser, Node 18 and later) and `crypto.getRandomValues` for the new ID.

| PDF code | When |
| --- | --- |
| `unsupported-format` | Not a PDF |
| `unsupported-field` | A field the library does not know |
| `invalid-value` | A value that is not a string or null, a date in another form, or a source that is not a Blob |
| `damaged` | The file cannot be read, has no pages, or its new copy did not read back as the same document |
| `too-large` | Past a limit above |
| `encrypted` | The file is encrypted |
| `signed` | The file is signed |
| `xfa-form` | The file holds an XFA form |

## Errors

The functions reject with a `MetadataError` whose `code` is one of:

| Code | When |
| --- | --- |
| `unsupported-format` | The file is not JPEG, PNG, WebP, HEIC or AVIF |
| `unsupported-field` | A field the library does not know, or `orientation` in a WebP, HEIC or AVIF |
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
| Everything | 21.82 KB |
| `readMetadata` alone | 6.58 KB |
| `editMetadata` alone | 14.08 KB |
| `stripMetadata` alone | 9.11 KB |
| `inspectMetadata` alone | 13.99 KB |
| `listMetadata` alone | 11.13 KB |
| `edit-metadata/pdf`, everything | 12.26 KB |
| `edit-metadata/pdf`, `readMetadata` alone | 6.43 KB |
| `edit-metadata/pdf`, `editMetadata` alone | 10.27 KB |
| `edit-metadata/pdf`, `stripMetadata` alone | 10.16 KB |

## Where it runs

ES modules with type declarations. The type check of this package runs without the DOM library, and its tests run in Node. `npm run manual` (in this folder, or `npm run manual:metadata` in the root of the repository) serves a page that runs the same functions in the browser in front of you, on the page and in a worker.

Not handled: video. IPTC is read and written in no format; in JPEG its old values are removed.

## Tests

```sh
npm test
```

The tests here cover what this package adds: the public functions on `File` and `Blob`, the five error codes, `inspectMetadata` on 3000 files damaged at random, Content Credentials, and `listMetadata`: what it shows in each format, a zlib bomb, and its promise to `stripMetadata` on every sample, on pictures encoded by Pillow and libwebp, and on 3000 files damaged at random. How fields are read, edited and removed byte by byte is covered by the tests of `image-recode`, which runs the same files through Pillow and `webpmux`.

## Licence

MIT
