'use client';

import { convertImage } from 'image-recode';
import { useConvertImage } from 'image-recode/react';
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
  const [, setTick] = useState(0);
  const first = useRef({ convert, cancel });
  const statuses = useRef([]);
  if (statuses.current.at(-1) !== status) statuses.current.push(status);
  const same = useRef(true);
  same.current &&= first.current.convert === convert && first.current.cancel === cancel;
  // Written inline, so a new object on every render. It must not start anything by itself.
  const options = { to: 'webp', resize: { width: 200 } };

  useEffect(() => {
    (async () => {
      await runCheck(convertImage);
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
    })();
  }, []);
  // The shared check writes into #out itself, so React must not own its text.
  return (
    <>
      <pre id="out">running…</pre>
      <p id="hook">
        hook: {status} {result ? result.file.name : ''} {error ? error.code : ''}
      </p>
    </>
  );
}
