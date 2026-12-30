# Metadata: carrying, editing, removing

What is carried over by a conversion, what `readMetadata` and `editMetadata` do, and what `stripMetadata` removes. The rules for reading, editing and removing are the same in the package [`edit-metadata`](https://github.com/vitalbadjo/image-recode/tree/main/packages/edit-metadata).

## Metadata

The input is always rotated as its EXIF orientation says, in every mode.

| Mode | EXIF and XMP | Place (GPS) |
| --- | --- | --- |
| `'strip'` (default) | not carried over | not carried over |
| `'keep'` | carried over | removed from EXIF and from XMP |
| `'keep-with-gps'` | carried over | kept |

In both `keep` modes:

- **Orientation is set to 1**, because the pixels are already upright. Size tags are set to the new size.
- **Never carried over:** the EXIF thumbnail, MakerNote, an ICC profile, the XMP thumbnail, and XMP/IPTC/Photoshop blocks stored inside EXIF.
- **"Place" in XMP** means every `GPS…` property, `photoshop:City`, `State`, `Country`, `Iptc4xmpCore:Location`, `CountryCode`, and `Iptc4xmpExt:LocationCreated` and `LocationShown`.
- The byte order of the EXIF block is kept as it was.

Metadata never costs you the image. If a block cannot be carried over, the conversion still succeeds and `warnings` says what was left out:

| Warning | Meaning |
| --- | --- |
| `exif-invalid` | The EXIF block could not be read. Single unreadable entries are skipped silently |
| `xmp-invalid` | The XMP packet is not UTF-8 XMP |
| `exif-too-large`, `xmp-too-large` | The block does not fit into a JPEG segment (64 KB, JPEG output only), or the XMP packet is larger than 256 KB (any output) |
| `metadata-source-unsupported` | The input is not JPEG, PNG, WebP, AVIF or HEIC (an SVG, for one) |
| `metadata-failed` | The result could not take metadata; it has none |

The one exception is the `editMetadata` option together with `'keep'` or `'keep-with-gps'`: the edit is made on the carried blocks, and if it cannot be made safely the conversion rejects with `metadata-invalid` or `metadata-too-large`, as `editMetadata` would.

Two warnings are not about metadata: `resize-limited` is about the size (see [Resizing](https://github.com/vitalbadjo/image-recode/blob/main/docs/usage.md#resizing)), and `svg-external-lost` about parts of an SVG kept in other files (see [SVG input](https://github.com/vitalbadjo/image-recode/blob/main/docs/usage.md#svg-input)).

## Editing metadata

`editMetadata(file, edit)` returns `{ file }`: the same format, the same name, the same compressed image. `readMetadata(file)` returns the fields as they are now, for example to fill a form.

| Field | Value | Where it is written |
| --- | --- | --- |
| `author` | string | EXIF `Artist`, XMP `dc:creator` |
| `description` | string | EXIF `ImageDescription`, XMP `dc:description` |
| `copyright` | string | EXIF `Copyright`, XMP `dc:rights` |
| `takenAt` | `'2024-05-06T07:08:09+02:00'` | EXIF `DateTimeOriginal`, `OffsetTimeOriginal`, `SubSecTimeOriginal`; XMP `exif:DateTimeOriginal`, `photoshop:DateCreated` |
| `location` | `{ latitude, longitude, altitude? }` | EXIF GPS directory, XMP `exif:GPS…` |
| `orientation` | 1..8 | EXIF `Orientation`, XMP `tiff:Orientation`. JPEG and PNG only |

A value sets the field, `null` removes it, a key you leave out is not touched. Text is stored as UTF-8.

- **What `readMetadata` returns can be given back to `editMetadata` as it is.** A date that XMP stores without a time or without seconds is read with the missing part as zero; a date in any other form is left out. For a WebP an `orientation` equal to the one in the file is accepted and changes nothing.
- **`takenAt` is a string, not a `Date`.** EXIF stores the wall-clock time and the UTC offset separately, and a `Date` would lose the first. The offset and fractional seconds are optional; `Z` is written as `+00:00`.
- **Reading:** EXIF wins. XMP is used for a field that EXIF does not have.
- **Writing:** always to EXIF, and to XMP if the file already has an XMP packet. XMP is never created. In XMP a changed field is first removed in every notation (attribute, element, the `tiff:` twin of a `dc:` property) and then written once.
- **IPTC (JPEG):** this library does not write IPTC, but a changed field is removed from the IPTC record so that the old author, caption, date or place does not stay behind. Other IPTC fields stay.
- **`location`** replaces the previous place entirely: the old GPS directory, every place property in XMP (the list under [Metadata](#metadata)), the IPTC city, state and country. The camera's `MakerNote` is removed with it, because cameras often repeat the position there in a format nobody documents. Any other edit leaves `MakerNote` alone, at the same offset.
- **Nothing else changes.** Unknown tags, the thumbnail, the ICC profile and every other block of the file keep their bytes. Inside the EXIF block nothing moves: new values go to the end of the block or into the space of the value they replace, and replaced values are overwritten with zeros, so the old text cannot be recovered from the file.
- **`orientation` is refused for WebP** (`invalid-options`): browsers disagree about it. Safari turns a WebP by its EXIF tag, Chrome does not, so the same file would look different depending on who opens it. Both turn JPEG and PNG.
- The byte order of an existing EXIF block is kept. A file without EXIF gets a little-endian block; a block that ends up empty is removed. When fields are removed, the blanked end of the block is cut off, so the file shrinks again.
- **Files encoded by Safari already have EXIF.** Its JPEG and PNG encoder adds a small block (colour space and size, 68 bytes). Editing keeps those tags, and removing every field you set leaves that block, not a file without metadata.
- **HEIC is not read.** `editMetadata` and `readMetadata` reject it with `unsupported-format`. Note that Safari converts a HEIC photo to JPEG itself when it is picked through an `<input type="file">` whose `accept` does not list HEIC; the page then receives a JPEG with the metadata Safari chose to write.

With `convertImage`, `editMetadata: {...}` applies the same edit to the result. With `metadata: 'strip'` the result carries only the fields you give; with `'keep'` they replace the input's values. `orientation` is not accepted there, because the pixels are already upright.

A field can be stored in more places than the editor writes to. So that no old value stays behind:

- a second XMP packet in a JPEG, and copies of XMP, IPTC or Photoshop data stored as tags inside the EXIF block, are removed by any edit;
- place properties in XMP are found under whatever prefix the packet gives their namespace;
- a PNG that also keeps metadata in text chunks (`tEXt`, `zTXt`, the "Raw profile" chunks ImageMagick writes, compressed or repeated XMP) is refused with `metadata-invalid`;
- a JPEG whose extended XMP (the overflow of a very large packet) names a place is refused when the edit changes `location`. Other edits leave the extended XMP as it is.

Not handled: IPTC outside JPEG, more than one author (the first is read, one is written), and author, description, copyright or date properties written under an unusual namespace prefix. An XMP packet above 256 KB is not edited (`metadata-too-large`). When a file is refused, `stripMetadata` still removes everything.

## Removing all metadata

`stripMetadata(file)` returns `{ file }`: the same format and name, the same compressed image, no metadata. Unlike `convertImage` with `metadata: 'strip'` it does not re-encode, so the picture loses nothing and the file only gets smaller. To add an author afterwards, call `editMetadata` on the result.

| Format | Removed | Kept |
| --- | --- | --- |
| JPEG | EXIF (camera, settings, MakerNote, thumbnail, GPS), XMP and extended XMP, IPTC and the Photoshop block, comments, the JFXX thumbnail, every other application segment | The JFIF header, APP2 (ICC profile, multi-picture index, gain-map data), APP14 (Adobe colour information), all tables and the scan |
| PNG | `eXIf`, every text chunk (`tEXt`, `zTXt`, `iTXt`, so XMP too, compressed or not), `tIME`, and chunks the PNG specification does not define | The image, palette and transparency, colour chunks (`iCCP`, `sRGB`, `gAMA`, `cHRM`, `cICP`, …), `pHYs`, animation chunks |
| WebP | `EXIF`, `XMP `, unknown chunks | `VP8 `, `VP8L`, `ALPH`, `ICCP`, animation chunks |

- **Orientation stays.** If the EXIF block says the picture is stored turned (orientation 2 to 8), the result gets a 26-byte EXIF block with that one tag, so the picture still shows the right way up. Otherwise the result has no EXIF at all.
- **The colour profile stays**, because without it the colours change.
- **Damaged metadata is not an error here.** Blocks are removed whole, so an EXIF block that `editMetadata` refuses, or XMP stored compressed in a PNG, simply goes.
- A file that has nothing to remove comes back unchanged.
- **What comes after the picture goes too**: bytes behind the end of a JPEG (the video of a motion photo, vendor data) or of a PNG, and comments or application segments between the scans of a progressive JPEG. A multi-picture JPEG is the exception, see below. Text inside the colour profile stays with the profile.
- A WebP file that is cut short or has no image data is refused with `metadata-invalid`, by `editMetadata` too: copying the readable part would lose the rest.
- **Multi-picture JPEGs** (a gain map or a depth map stored after the main picture): the pictures behind the first one are found through the index and cleaned too. Their EXIF, XMP, comments and other application segments become empty comments of the same length, because the index counts bytes from its own position; segments behind the index in the first picture are blanked the same way. APP2 (ICC profile, gain-map data) and APP14 stay. XMP that describes an HDR gain map keeps those properties and nothing else (Adobe's `hdrgm`, Apple's `HDRGainMap` and the `apdi` description of the auxiliary picture), so an HDR photo stays HDR: checked with ImageIO on HDR JPEGs written by macOS from iPhone photos. An index whose addresses point outside the file or not at a picture is an error (`metadata-invalid`), not a clean file. Changing or removing the place in `editMetadata` also removes GPS and place properties from the other pictures.
