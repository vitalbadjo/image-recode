// Shared by the three consumer apps. Makes the browser behave like Safari
// (canvas returns PNG when asked for WebP), converts a generated image and
// reports which encoder ran, whether it ran in a worker, whether the
// metadata code loaded, whether JPEG and AVIF came from the library's encoders and
// how a small HEIC file (written by macOS from a generated picture) was read.

/**
 * @param convertImage the function imported from 'image-recode' by the app,
 *   so that it resolves from the app's own node_modules.
 */
export async function runCheck(convertImage) {
  const report = { bundler: document.body.dataset.bundler };
  try {
    // Pretend to be Safari.
    if (typeof OffscreenCanvas === 'function') {
      const original = OffscreenCanvas.prototype.convertToBlob;
      OffscreenCanvas.prototype.convertToBlob = function (options) {
        return original.call(this, options?.type === 'image/webp' ? { type: 'image/png' } : options);
      };
    }
    const originalToBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
      return originalToBlob.call(this, callback, type === 'image/webp' ? 'image/png' : type, quality);
    };

    // Count workers that actually start.
    let workers = 0;
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args);
        workers++;
        report.workerUrl = String(args[0]);
        this.addEventListener('error', () => (report.workerError = true));
      }
    };

    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 400;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#2a6fdb';
    ctx.fillRect(0, 0, 640, 400);
    ctx.fillStyle = '#f2c14e';
    ctx.fillRect(100, 80, 300, 200);
    const png = await new Promise((resolve) => originalToBlob.call(canvas, resolve, 'image/png'));

    const { file, encoder } = await convertImage(new File([png], 'photo.png', { type: 'image/png' }), {
      to: 'webp',
      quality: 80,
    });
    // The lazily loaded metadata code has to survive bundling too.
    const kept = await convertImage(new File([png], 'photo.png', { type: 'image/png' }), {
      to: 'webp',
      metadata: 'keep',
    });
    // JPEG comes from the library's own encoder, in a worker of its own.
    const jpeg = await convertImage(new File([png], 'photo.png', { type: 'image/png' }), { to: 'jpeg', chroma: '4:4:4' });
    const jpegHead = new Uint8Array(await jpeg.file.slice(0, 2).arrayBuffer());
    const jpegBitmap = await createImageBitmap(jpeg.file);
    // AVIF comes from the library's own encoder too: WebAssembly in workers of its own.
    let avif;
    try {
      const out = await convertImage(new File([png], 'photo.png', { type: 'image/png' }), { to: 'avif', quality: 60 });
      const avifHead = new Uint8Array(await out.file.slice(4, 12).arrayBuffer());
      const avifBitmap = await createImageBitmap(out.file);
      avif = `${out.encoder} ${out.file.type} ${String.fromCharCode(...avifHead)} ${avifBitmap.width}x${avifBitmap.height}`;
    } catch (error) {
      avif = `${error.code}: ${error.message}`;
    }
    // HEIC: the browser itself where it can, the lazy HEIF chunks and the video decoder elsewhere.
    const heicBytes = Uint8Array.from(atob(HEIC), (c) => c.charCodeAt(0));
    let heic;
    try {
      const native = await createImageBitmap(new Blob([heicBytes])).then(() => 'browser', () => 'library');
      const read = await convertImage(new File([heicBytes], 'photo.heic'), { to: 'png' });
      const heicBitmap = await createImageBitmap(read.file);
      heic = `${native} ${read.file.type} ${heicBitmap.width}x${heicBitmap.height}`;
    } catch (error) {
      heic = `${error.code}: ${error.message}`;
    }
    const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    const bitmap = await createImageBitmap(file);
    Object.assign(report, {
      ok: true,
      encoder,
      type: file.type,
      riff: String.fromCharCode(...head.subarray(0, 4)) + String.fromCharCode(...head.subarray(8, 12)),
      size: `${bitmap.width}x${bitmap.height}`,
      bytes: file.size,
      workers,
      metadata: kept.file.size === file.size && kept.warnings.length === 0 ? 'ok' : 'unexpected',
      jpeg: `${jpeg.encoder} ${jpeg.file.type} ${jpegHead[0].toString(16)}${jpegHead[1].toString(16)} ${jpegBitmap.width}x${jpegBitmap.height}`,
      avif,
      heic,
    });
  } catch (error) {
    Object.assign(report, { ok: false, error: `${error.code ?? ''} ${error.message}` });
  }
  document.body.dataset.report = JSON.stringify(report);
  document.getElementById('out').textContent = JSON.stringify(report, null, 2);
}

/** 64x48, written by macOS (sips) from a picture made for this check. */
const HEIC =
  'AAAAJGZ0eXBoZWljAAAAAG1pZjFNaVBybWlhZk1pSEJoZWljAAABhm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAADnBpdG0AAAAAAAEAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAOZpcHJwAAAAxWlwY28AAAATY29scm5jbHgAAgACAAaAAAAADGNsbGkAywBAAAAAFGlzcGUAAAAAAAAAQAAAADAAAAAJaXJvdAAAAAAQcGl4aQAAAAADCAgIAAAAcWh2Y0MBA3AAAACwAAAAAAAe8AD8/fj4AAALA6AAAQAXQAEMAf//A3AAAAMAsAAAAwAAAwAecCShAAEAI0IBAQNwAAADALAAAAMAAAMAHqAUIEHBjE4h7kWVTcCAgYAgogABAAlEAcBhcshAUyQAAAAZaXBtYQAAAAAAAAABAAEGgQIDBYaEAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAAboAAACtAAAAAW1kYXQAAAAAAAAAvQAAAKkoAa+hEtAaXr3+z3r5v/9qbnYch4IDSfozy4y8h8gwWAz86DD2nE46H+txqGuBizUv2ncnVt4zWq3UHA/ukolc6H+eNPhiv//9ZJvEMqgalZRWX/4AOdL6+6C0oczhSERhdAarKJq2NM7aQeptmMnRkKKLWI4htMg2CohICMq9PxEBmwlP7a9VVA2+zGCoM87554Trf+1erHt/k3LmO+u9YlF00K8rU4mQ';
