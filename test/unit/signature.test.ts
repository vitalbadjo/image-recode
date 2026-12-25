import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectFormat } from '../../src/signature.ts';
import { encodeWebp } from '../../src/webp/encode.ts';

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);
const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0));

test('recognises PNG, JPEG and WebP by their first bytes', () => {
  assert.equal(detectFormat(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13)), 'png');
  assert.equal(detectFormat(bytes(0xff, 0xd8, 0xff, 0xe0, 0, 16, ...ascii('JFIF'))), 'jpeg');
  assert.equal(detectFormat(bytes(...ascii('RIFF'), 1, 2, 3, 4, ...ascii('WEBP'))), 'webp');
});

test('a PNG that claims to be WebP is still a PNG', () => {
  // This is what Safari hands back from canvas.toBlob(cb, 'image/webp').
  const png = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13);
  assert.notEqual(detectFormat(png), 'webp');
});

test('other RIFF files, short input and garbage are not images', () => {
  assert.equal(detectFormat(bytes(...ascii('RIFF'), 1, 2, 3, 4, ...ascii('WAVE'))), null);
  assert.equal(detectFormat(bytes(...ascii('RIFF'), 1, 2, 3, 4)), null);
  assert.equal(detectFormat(bytes()), null);
  assert.equal(detectFormat(bytes(0xff, 0xd8)), null);
  assert.equal(detectFormat(bytes(...ascii('GIF89a'), 0, 0, 0, 0, 0, 0)), null);
});

test('the encoder output is recognised as WebP', () => {
  const file = encodeWebp({ data: new Uint8Array(4 * 4 * 4).fill(255), width: 4, height: 4 });
  assert.equal(detectFormat(file), 'webp');
});
