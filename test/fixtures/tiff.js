// Builds EXIF (TIFF) blocks and an XMP packet for tests. Plain JavaScript so
// that both the Node tests and the manual browser page can import it. It is
// deliberately independent of src/metadata: it shares no code with it.

const SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

/**
 * Serialise directories. An entry is [tag, type, value] where value is a
 * string (ASCII), an array of numbers, an array of [numerator, denominator]
 * pairs (rationals), a Uint8Array, `{ ifd: entries }` for a child directory
 * or `{ blob: bytes }` for data referenced by its offset.
 */
export function buildTiff({ little = true, ifd0, ifd1 }) {
  const buf = [];
  const u16 = (v) => (little ? [v & 255, v >> 8] : [v >> 8, v & 255]);
  const u32 = (v) => (little ? [v & 255, (v >> 8) & 255, (v >> 16) & 255, v >>> 24] : [v >>> 24, (v >> 16) & 255, (v >> 8) & 255, v & 255]);
  const put = (at, bytes) => bytes.forEach((b, i) => (buf[at + i] = b));
  const append = (bytes) => {
    if (buf.length & 1) buf.push(0);
    const at = buf.length;
    for (const b of bytes) buf.push(b);
    return at;
  };
  const encode = (type, value) => {
    if (typeof value === 'string') return [...value].map((c) => c.charCodeAt(0)).concat(0);
    if (value instanceof Uint8Array) return [...value];
    if (type === 5 || type === 10) return value.flatMap(([n, d]) => [...u32(n), ...u32(d)]);
    if (type === 3) return value.flatMap(u16);
    if (type === 4 || type === 9) return value.flatMap(u32);
    return value;
  };
  const writeDir = (entries, next) => {
    const start = append(new Array(2 + entries.length * 12 + 4).fill(0));
    put(start, u16(entries.length));
    [...entries]
      .sort((a, b) => a[0] - b[0])
      .forEach(([tag, type, value], i) => {
        const at = start + 2 + i * 12;
        let data;
        if (value && value.ifd) data = u32(writeDir(value.ifd));
        else if (value && value.blob) data = u32(append([...value.blob]));
        else data = encode(type, value);
        put(at, [...u16(tag), ...u16(type), ...u32(data.length / SIZE[type])]);
        put(at + 8, data.length > 4 ? u32(append(data)) : data);
      });
    if (next) put(start + 2 + entries.length * 12, u32(writeDir(next)));
    return start;
  };
  buf.push(...(little ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42), ...u32(8));
  writeDir(ifd0, ifd1);
  return Uint8Array.from(buf);
}

export const MAKER_NOTE = 'MAKERNOTE-SECRET-SERIAL-0042';
export const THUMBNAIL = Uint8Array.from([0xff, 0xd8, 0xff, 0xdb, ...'THUMBNAIL-PIXELS'.split('').map((c) => c.charCodeAt(0)), 0xff, 0xd9]);

/**
 * A realistic EXIF block: camera tags, orientation, an Exif directory with a
 * MakerNote, a GPS directory and a thumbnail directory.
 */
export function sampleExif({ little = true, orientation = 6, gps = true, makerNote = true, thumbnail = true } = {}) {
  const text = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
  const exif = [
    [0x829a, 5, [[1, 125]]],
    [0x8827, 3, [200]],
    [0x9000, 7, text('0232')],
    [0x9003, 2, '2024:05:06 07:08:09'],
    [0xa001, 3, [65535]],
    [0xa002, 4, [4000]],
    [0xa003, 4, [3000]],
    [0xa005, 4, { ifd: [[0x0001, 2, 'R98'], [0x0002, 7, text('0100')]] }],
  ];
  if (makerNote) exif.push([0x927c, 7, text(MAKER_NOTE.padEnd(64, '.'))]);
  const ifd0 = [
    [0x010f, 2, 'TestCam'],
    [0x0110, 2, 'Model T'],
    [0x0112, 3, [orientation]],
    [0x011a, 5, [[72, 1]]],
    [0x0131, 2, 'fixture 1.0'],
    [0x0132, 2, '2024:05:06 07:08:09'],
    [0x8769, 4, { ifd: exif }],
  ];
  if (gps) {
    ifd0.push([0x8825, 4, {
      ifd: [
        [0x0000, 1, [2, 3, 0, 0]],
        [0x0001, 2, 'N'],
        [0x0002, 5, [[44, 1], [49, 1], [1234, 100]]],
        [0x0003, 2, 'E'],
        [0x0004, 5, [[20, 1], [27, 1], [4321, 100]]],
        [0x0006, 5, [[117, 1]]],
      ],
    }]);
  }
  const ifd1 = thumbnail
    ? [[0x0103, 3, [6]], [0x0201, 4, { blob: THUMBNAIL }], [0x0202, 4, [THUMBNAIL.length]]]
    : undefined;
  return buildTiff({ little, ifd0, ifd1 });
}

/** An XMP packet with location in attribute and element form, a thumbnail and padding. */
export function sampleXmp({ orientation = 6 } = {}) {
  const xml = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:xmpGImg="http://ns.adobe.com/xap/1.0/g/img/"
    xmlns:tiff="http://ns.adobe.com/tiff/1.0/"
    xmlns:exif="http://ns.adobe.com/exif/1.0/"
    xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmp:CreatorTool="FixtureTool 2"
    tiff:Orientation="${orientation}"
    tiff:ImageWidth="4000"
    exif:GPSLatitude="44,49.2056N"
    exif:GPSAltitude='117/1'
    photoshop:City="Testville">
   <exif:GPSLongitude>20,27.7201E</exif:GPSLongitude>
   <exif:PixelXDimension>4000</exif:PixelXDimension>
   <dc:creator><rdf:Seq><rdf:li>Ann Author</rdf:li></rdf:Seq></dc:creator>
   <xmp:Thumbnails><rdf:Alt><rdf:li rdf:parseType="Resource"><xmpGImg:image>VEhVTUJOQUlM</xmpGImg:image></rdf:li></rdf:Alt></xmp:Thumbnails>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
${' '.repeat(2000)}
<?xpacket end="w"?>`;
  return new TextEncoder().encode(xml);
}
