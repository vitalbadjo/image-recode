'use client';

import { convertImage } from 'image-recode';
import { useEffect } from 'react';
import { runCheck } from '../../shared/check.js';

export default function Page() {
  useEffect(() => {
    runCheck(convertImage);
  }, []);
  return <pre id="out">running…</pre>;
}
