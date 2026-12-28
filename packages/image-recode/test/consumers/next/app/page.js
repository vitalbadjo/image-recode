'use client';

import { convertImage } from 'image-recode';
import { convertGif, convertVideo } from 'image-recode/gif';
import { useConvertImage, useConvertImages } from 'image-recode/react';
import { useEffect, useRef, useState } from 'react';
import { runCheck } from '../../shared/check.js';

/** A small PNG to convert. */
async function sample() {
  const canvas = document.createElement('canvas');
  canvas.width = 400;
  canvas.height = 300;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#2a6fdb';
  ctx.fillRect(0, 0, 400, 300);
  const png = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  return new File([png], 'hook.png', { type: 'image/png' });
}

export default function Page() {
  const { convert, cancel, status, result, error } = useConvertImage();
  const batch = useConvertImages();
  const progress = useRef([]);
  const step = `${batch.status} ${batch.done}/${batch.total}`;
  if (progress.current.at(-1) !== step) progress.current.push(step);
  const [, setTick] = useState(0);
  // Cancels the second batch as soon as its first file is on the screen.
  const cancelAfterFirst = useRef(false);
  useEffect(() => {
    if (cancelAfterFirst.current && batch.status === 'converting' && batch.done === 1) {
      cancelAfterFirst.current = false;
      batch.cancel();
    }
  });
  const first = useRef({ convert, cancel });
  const statuses = useRef([]);
  if (statuses.current.at(-1) !== status) statuses.current.push(status);
  const same = useRef(true);
  same.current &&= first.current.convert === convert && first.current.cancel === cancel;
  const firstBatch = useRef(batch);
  same.current &&= firstBatch.current.convert === batch.convert && firstBatch.current.cancel === batch.cancel;
  // Written inline, so a new object on every render. It must not start anything by itself.
  const options = { to: 'webp', resize: { width: 200 } };

  useEffect(() => {
    (async () => {
      await runCheck(convertImage, convertGif, convertVideo);
      const file = await sample();
      // Renders without a call to convert: nothing may start.
      for (let i = 0; i < 3; i++) setTick((n) => n + 1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const idleAfterRenders = statuses.current.join(',');
      // A conversion that is cancelled, one that is replaced, one that finishes.
      const cancelled = convert(file, options);
      cancel();
      const replaced = convert(file, { to: 'png' });
      const done = convert(file, options);
      const outcomes = [await cancelled, await replaced, await done];
      // Let the finished state be rendered before the next conversion starts.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const failed = await convert(new File(['not an image'], 'broken.jpg'), options);
      await new Promise((resolve) => setTimeout(resolve, 100));
      document.body.dataset.hook = JSON.stringify({
        idleAfterRenders,
        outcomes: outcomes.map((o) => (o ? `${o.file.name} ${o.file.type} ${o.encoder}` : 'nothing')),
        failed: failed === undefined,
        sameFunctions: same.current,
        statuses: statuses.current.join(','),
      });

      // Several files: a broken one in the middle, then a batch cancelled after its first file.
      const broken = new File(['not an image'], 'broken.jpg');
      const all = await batch.convert([file, broken, file], options);
      await new Promise((resolve) => setTimeout(resolve, 100));
      cancelAfterFirst.current = true;
      const pending = batch.convert([file, file, file], { to: 'png', resize: { width: 100 } });
      const cancelled3 = await pending;
      await new Promise((resolve) => setTimeout(resolve, 100));
      document.body.dataset.batch = JSON.stringify({
        all: all.map((item) => (item.file ? `${item.file.name} ${item.encoder}` : item.error.code)),
        cancelled: cancelled3 === undefined,
        progress: progress.current.join(', '),
        sameFunctions: same.current,
      });

      // AVIF through both hooks.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const avif = await convert(file, { to: 'avif', quality: 60 });
      const avifs = await batch.convert([file, file], { to: 'avif', quality: 60 });
      document.body.dataset.avif = JSON.stringify({
        hook: avif ? `${avif.file.name} ${avif.file.type} ${avif.encoder}` : 'nothing',
        batch: avifs ? avifs.map((item) => (item.file ? `${item.file.name} ${item.encoder}` : item.error.code)) : 'nothing',
      });
    })();
  }, []);
  // The shared check writes into #out itself, so React must not own its text.
  return (
    <>
      <pre id="out">running…</pre>
      <p id="hook">
        hook: {status} {result ? result.file.name : ''} {error ? error.code : ''}
      </p>
      <p id="batch">
        batch: {batch.status} {batch.done}/{batch.total}, kept {batch.items.filter((item) => item.file).length} files
      </p>
    </>
  );
}
