// The examples of the README as TypeScript: `npm run typecheck` fails if the
// public types stop fitting them. Nothing here runs a conversion.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { convertImages, type ConvertedItem } from '../../src/index.ts';
import type { UseConvertImages } from '../../src/react.ts';

/** The first example of the README, with a file input's list. */
export async function readmeLoop(files: FileList, upload: (file: File) => void): Promise<void> {
  for await (const { source, file, error } of convertImages(files, { to: 'webp', resize: { width: 1600 } })) {
    if (error) console.warn(source.name, error.code);
    else upload(file);
  }
}

/** The list of the batch hook's example. */
export function readmeList(items: UseConvertImages['items']): string[] {
  return items.map((item) => `${item.source.name}: ${item.file ? `${item.file.size} bytes` : `failed (${item.error.code})`}`);
}

test('an item is a result or an error, never half of each', () => {
  const failed: ConvertedItem = { source: new Blob([]), error: new Error('x') as never };
  // @ts-expect-error a failed item has no file
  const wrong: ConvertedItem = { source: new Blob([]), error: new Error('x') as never, file: new File([], 'a') };
  assert.ok(failed && wrong);
  assert.equal(typeof readmeLoop, 'function');
  assert.deepEqual(readmeList([]), []);
});
