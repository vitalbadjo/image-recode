import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rewriteXmp } from '../../src/metadata/xmp.ts';
import { sampleXmp } from '../fixtures/tiff.js';

const text = (bytes: Uint8Array | null): string => new TextDecoder().decode(bytes ?? new Uint8Array(0));
const rewrite = (xml: string, gps = false): string =>
  text(rewriteXmp(new TextEncoder().encode(xml), { gps, width: 800, height: 600 }));
const wrap = (inner: string): string => `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF>${inner}</rdf:RDF></x:xmpmeta>`;

test('location is removed as attribute, element, empty element and structure', () => {
  const out = rewrite(
    wrap(
      `<rdf:Description exif:GPSLatitude="1,2N" exif:GPSLongitude='3,4E' dc:title="Kept" drone-dji:GpsLatitude="5.5">` +
        `<exif:GPSAltitude>10/1</exif:GPSAltitude><exif:GPSMapDatum/>` +
        `<Iptc4xmpExt:LocationCreated><rdf:Bag><rdf:li Iptc4xmpExt:City="X"/></rdf:Bag></Iptc4xmpExt:LocationCreated>` +
        `<Iptc4xmpCore:Location>Somewhere</Iptc4xmpCore:Location><dc:subject>GPSless</dc:subject>` +
        `</rdf:Description>`,
    ),
  );
  assert.doesNotMatch(out, /exif:GPS|GpsLatitude|LocationCreated|Iptc4xmpCore:Location|Somewhere|1,2N|3,4E|10\/1/);
  assert.match(out, /dc:title="Kept"/);
  assert.match(out, /<dc:subject>GPSless<\/dc:subject>/, 'values that merely mention GPS stay');
});

test('with gps: true nothing about the place is touched', () => {
  const xml = wrap('<rdf:Description exif:GPSLatitude="1,2N" photoshop:City="Town"/>');
  assert.equal(rewrite(xml, true), xml);
});

test('orientation and sizes are rewritten in both forms', () => {
  const out = rewrite(
    wrap(
      `<rdf:Description tiff:Orientation="8" tiff:ImageLength='3000'>` +
        `<tiff:ImageWidth>4000</tiff:ImageWidth><exif:PixelYDimension>3000</exif:PixelYDimension></rdf:Description>`,
    ),
  );
  assert.match(out, /tiff:Orientation="1"/);
  assert.match(out, /tiff:ImageLength="600"/);
  assert.match(out, /<tiff:ImageWidth>800<\/tiff:ImageWidth>/);
  assert.match(out, /<exif:PixelYDimension>600<\/exif:PixelYDimension>/);
});

test('the sample packet stays well-formed and loses its padding and thumbnail', () => {
  const out = text(rewriteXmp(sampleXmp(), { gps: false, width: 800, height: 600 }));
  assert.ok(out.length < 1500, `packet is ${out.length} characters`);
  assert.match(out, /^<\?xpacket begin=/);
  assert.match(out, /<\?xpacket end="w"\?>$/);
  assert.doesNotMatch(out, /Thumbnails|xmpGImg:image/);
  // Every opened element is closed again.
  const opened = [...out.matchAll(/<([\w-]+:[\w-]+)(?=[\s>])(?![^>]*\/>)/g)].map((m) => m[1]).sort();
  const closed = [...out.matchAll(/<\/([\w-]+:[\w-]+)\s*>/g)].map((m) => m[1]).sort();
  assert.deepEqual(opened, closed);
});
