// Shared by the three consumer apps. Makes the browser behave like Safari
// (canvas returns PNG when asked for WebP), converts a generated image and
// reports which encoder ran, whether it ran in a worker, whether the
// metadata code loaded and whether JPEG came from the library's encoder.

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
    });
  } catch (error) {
    Object.assign(report, { ok: false, error: `${error.code ?? ''} ${error.message}` });
  }
  document.body.dataset.report = JSON.stringify(report);
  document.getElementById('out').textContent = JSON.stringify(report, null, 2);
}
