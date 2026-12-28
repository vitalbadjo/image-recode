// Shared by the three consumer apps. Makes the browser behave like Safari
// (canvas returns PNG when asked for WebP), converts a generated image and
// reports which encoder ran, whether it ran in a worker, whether the
// metadata code loaded, whether JPEG and AVIF came from the library's encoders,
// how a small HEIC file (written by macOS from a generated picture) was read and
// what convertGif made of a small animation and convertVideo of a short video.

/**
 * @param convertImage the function imported from 'image-recode' by the app,
 *   so that it resolves from the app's own node_modules.
 * @param convertGif the function imported from 'image-recode/gif' by the app.
 * @param convertVideo the same entry's video function.
 */
export async function runCheck(convertImage, convertGif, convertVideo) {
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
    const counted = workers;
    // An animated GIF: to WebP and to a smaller GIF, each in a worker of the GIF entry.
    let gif;
    try {
      const gifBytes = Uint8Array.from(atob(GIF), (c) => c.charCodeAt(0));
      const animation = await convertGif(new File([gifBytes], 'moving.gif', { type: 'image/gif' }), { to: 'webp', quality: 75 });
      const shrunk = await convertGif(new File([gifBytes], 'moving.gif', { type: 'image/gif' }), { to: 'gif', resize: { width: 12 } });
      const animHead = new Uint8Array(await animation.file.slice(0, 16).arrayBuffer());
      const animBitmap = await createImageBitmap(animation.file);
      const gifBitmap = await createImageBitmap(shrunk.file);
      const lost = await convertImage(new File([gifBytes], 'moving.gif', { type: 'image/gif' }), { to: 'png' });
      gif = `${animation.file.type} ${String.fromCharCode(...animHead.subarray(12, 16))} ${animBitmap.width}x${animBitmap.height}, ${shrunk.file.type} ${gifBitmap.width}x${gifBitmap.height}, ${workers - counted} workers, ${lost.warnings.join(' ')}`;
    } catch (error) {
      gif = `${error.code}: ${error.message}`;
    }
    // A second of H.264 (64x48, 10 frames, made by ffmpeg from its test pattern) to GIF: the video worker.
    const beforeVideo = workers;
    let video;
    try {
      const mp4 = Uint8Array.from(atob(VIDEO), (c) => c.charCodeAt(0));
      const made = await convertVideo(new File([mp4], 'pattern.mp4', { type: 'video/mp4' }), { to: 'gif', fps: 5 });
      const videoBitmap = await createImageBitmap(made.file);
      video = `${made.file.type} ${videoBitmap.width}x${videoBitmap.height}, ${made.frames} frames, ${made.reader}, ${workers - beforeVideo} worker`;
    } catch (error) {
      video = `${error.code}: ${error.message}`;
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
      workers: counted,
      metadata: kept.file.size === file.size && kept.warnings.length === 0 ? 'ok' : 'unexpected',
      jpeg: `${jpeg.encoder} ${jpeg.file.type} ${jpegHead[0].toString(16)}${jpegHead[1].toString(16)} ${jpegBitmap.width}x${jpegBitmap.height}`,
      avif,
      heic,
      gif,
      video,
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

/** 24x16, three frames, made for this check. */
const GIF =
  'R0lGODlhGAAQAPEAADRVbF1PTtJQdKOVkiH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAGAAQAAAC2UQoMCJCgRERCoyIUGDEiAgFRkQoMCJCgRERChQYEaHAiAgFRkQoMCJChAIjIhQYEaHAiAgFRoyIUGBEhAIjIhQYEaFAgRERCoyIUGBEhAIjIkQoMCJCgRERCoyIUGDEiAgFRkQoMCJCgRERCty4cePGiAgFRkQoMCLCjRs3bhQYEaHAiAgFRty4ceNGhAIjIhQYEaHAjRs3boyIUGBEhAIjIty4ceNGgRERCoyIUGDEjRs3bkQoMCJCgRERCty4cePGiAgFRkQoMCLCjRs3bhQYEaHAiAgFRgUAIfkEAAoAAAAsAAAAABgAEAAAAtlEKDAiQoEREQqMiFBgxIgIBUZEKDAiQoEREQoUGBGhwIgIBUZEKDAiQoQCIyIUGBGhwIgIBUaMiFBgRIQCIyIUGBGhQIEREQqMiFBgRIQCIyJEKDAiQoEREQqMiFBgxIgIBUZEKDAiQoEREQoUGBGhwI0bN25EKDAiQoQCIyLcuHHjxogIBUaMiFBgxI0bN24UGBGhQIEREQrcuHHjRoQCIyJEKDAiwo0bN26MiFBgxIgIBUbcuHHjRoEREQoUGBGhwI0bN25EKDAiQoQCIyLcuHHjxogIBUYFACH5BAAKAAAALAAAAAAYABAAAALZRCgwIkKBEREKjIhQYMSICAVGRCgwIkKBEREKFBgRocCICAVGRCgwIkKEAiMiFBgRocCICAVGjIhQYESEAiMiFBgRoUCBEREKjIhQYESEAiMiRCgwIkKBEREKjIhQYMSICAVGRCgwIkKBEREKFBgRocCICAVG3Lhx40aEAiMiFBgRocCNGzdujIhQYESEAiMi3Lhx40aBEREKjIhQYMSNGzduRCgwIkKBEREK3Lhx48aICAVGRCgwIsKNGzduFBgRocCICAVG3Lhx40aEAiMiFBgRocCNGzduBQA7';

const VIDEO =
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAANMbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAnZ0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAEAAAAAwAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAAAAABAAAAAAHubWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAKABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABmW1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAVlzdGJsAAAAuXN0c2QAAAAAAAAAAQAAAKlhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAMABIAAAASAAAAAAAAAABFUxhdmM2My4yNC4xMDAgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAAL2F2Y0MBQsAK/+EAF2dCwArZBHsBEAAAAwAQAAADAUDxImSAAQAFaMuDyyAAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAABHkAAAAAAAAAAYc3R0cwAAAAAAAAABAAAACgAABAAAAAAUc3RzcwAAAAAAAAABAAAAAQAAABxzdHNjAAAAAAAAAAEAAAABAAAACgAAAAEAAAA8c3RzegAAAAAAAAAAAAAACgAABZIAAABvAAAAawAAAHUAAABfAAAAeAAAAFUAAABWAAAAUAAAAD8AAAAUc3RjbwAAAAAAAAABAAADfAAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABMYXZmNjMuMTYuMTAwAAAACGZyZWUAAAj6bWRhdAAAAm8GBf//a9xF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNjUgcjMyMjIgYjM1NjA1YSAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0wIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDE6MHgxMTEgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTAgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0xIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MCB3ZWlnaHRwPTAga2V5aW50PTEwIGtleWludF9taW49MSBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTEwIHJjPWNyZiBtYnRyZWU9MSBjcmY9MjMuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40MCBhcT0xOjEuMDAAgAAAAxtliIQn/kXsReKAAIGPigACAdAAvS3+gWOc37AAXpf30r//7+v/9H//9OADyUHvCClEgNGn1zAtEq6Nm/uvDDhAAFAVKAgABAfAAEAIU3AD47kpApK7qA3X7e3twAPDgJFNfljYiDKQFiIREQhkIJyEcuEP8NFv7UURBn5gw4oAAgM+EgAgAcAAQGgkAAQMwABA+AAEIjnsxryl7ncpQw/GZjK6nOpR0rWGHDGDgACCkAAI03+ACI3dr4//gUAAIBYAAjLgUAAILgAeABlbmucuHAAyqc1zScPzwgkEpycW5HzQXDLr/gwAAD8ALNlauHw9CgACAd/hDLndX//d8Bc4J3g3rZHbPg7DQNmfdook89/8eEAASMKAAwIAAQFwABAFDgAKUVqE9QMT+ug/8DdqLPiVKTRiMsg+1dp2twe0P/4IsBSZjJV4T/Z4TH/+ghFqen/T/7BHAHI2E7PvaxgqwxhRfpHiAYMB+ABaMMRlRTMlKU/f8GgIABkAgCCf4OCE4PuA6BnHKhr8bE0MR+AvjrZGYACfhqq7jwCxt33j4eggBwAMADwgABAKAOA0BwBgmABJcgcAGwAAlpQIwfOAy+CqYKJ37wDAuA/XIMALgA6LkgEwCZwBSfKiUHRTbYNLcBwAhDwJ4PA+FANM88T5BBkako+bf3fb8ghBjSmik1EeGAAIAI42EgAEABACQ0ABwADVcg0ASABpuVbzsAGAAeF3oxGOBOOGAAuAAICVXIHHAAEA60tz5LwQFBsX8kACHvDgGAJKdh+DAJ0A4EP8HCC8HQXHB4Isz9Ncg2Hfn+NgfIM3/3gjMKZ/hAEAAQJAAWuEAAf5wDBoAFAABAL25A4AGUAAQC7SbiACAAEALdlcAAwAAIAmphoCwA33INCwBU3JEEULrxEEwDfzwbDIQkPwduFw0AAc8Im6tOez0I///hiniH9IAENxtbIRewAFp+xWb55NAAAaAIj4RRaR8hJgAEAECngACCMDgHgA9UiIAPIwkBT7wtSBCkv+QimbgaiG+5A4GABZpAToXQmAVeCciiB/xMAIAn4AAABrQZo4TieNwAPt66/5//YUDPA/g2qFsQcFYpb6xWS+I8cGm5900z6e743itvVRX1XHM9sVY5+MJvqN9r8bxQYoDwYuheCycslAZb6IvMZnFEYUUysdsVZNLuX/xUO8XT3dZ6PgkUSTi22O6/AAAABnQZpUG4nxvFDFDxSxWGgyxMffkkkkr7zxoKTRtnoLYmZEu1/DvFa8TZJX3wFCeN8WuMR0Z63/+N4oMUHiixcKj5KDLeWsXyRobZZndZQVYhMi2zfhXi5GdysjRRInUW0cb9BdvZgbnAAAAHFBmmDcT43ihih4zQthY+RGW/t8R44xMyeL9xMyLdYl34e7rqD31IiTxxzPBR6RyZFuMuyVM5O49P43igxR5uL3QZYov3o23rPeJowptNMsRCZFWzS7+N4u+4OK6QjvuKjVHBQyQ9pHzLalrDekjpSOHAAAAFtBmoBHE+N4oYg/FYrBWUskI/7C6y41EFA/TFsVYl343n/UKDR/XU5+Oetj3JqFLy03+N5YMSPxcXJR8ap0eXrjIjh/tiEyI6d34evJ/C5pSkfHBymXiXX62akzAAAAdEGaoEcT43imDdTsVhY+I1LN7l8r9+jjTbB38YmZEzL9LX8Pc/XigzWlBluMKHUVYqyad00y0X8t743igwYumXi6UGWoj5nrPIjLfI5iEymKYdYhMirjEd+N6b7ihqMPzttEGW44xkQV04dqj4HtSzHOZVtYAAAAUUGawFcT43imLeKxWGjLR/d/RxjPV000xbbPvwvxNkUaYVfcf0pkpku45/NfxvFGKvVSV9X1XkYUH/vtiEzHH8L8Qsim2FvuNVItmMirfreNdAAAAFJBmuBnE+N4pvu4W+vjfr+jVZ+kLaYl2v4e6riHijCU+JKMt4wo0VbZNjTLWn8bxRri6pRlp5MSR+R+mMc/RVtiOs2X/xUO93xPinb4JTppv3+AAAAATEGbAHcT43hbS8Vn7Pfev0dlof040zGW6/gg4h4o1XOaHuYz1ttMm/8O8S9dU16z5HzUJ+Uy2mnL9+IhfifF4ZycaogpptlrBfUqr0AAAAA7QZsgJcT4W5O6L5+fo7lrNUxkvrfvwvxWKz5fTfiriO/D/bU/izU/H5qxrmzdms8v/iIKu74uLzfPFuA=';
