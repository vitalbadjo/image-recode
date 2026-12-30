// SVG input. A browser's createImageBitmap does not take an SVG file, so the
// picture is drawn through an <img>, at the size of the result. Loaded only
// for an SVG; needs a page, as a worker has neither <img> nor an XML parser.

import { ImageRecodeError } from '../errors.ts';
import type { ConvertWarning, ResizeOptions } from '../types.ts';
import { drawnSize, sizeOf } from './size.ts';

const SVG = 'http://www.w3.org/2000/svg';
const XLINK = 'http://www.w3.org/1999/xlink';
/** Copies made by `use`, nested ones multiplied: above this the browser stands still for seconds (100 000 took 3 s in Chrome 156). */
export const MAX_COPIES = 1e5;

const failed = (message: string, cause?: unknown): ImageRecodeError => new ImageRecodeError('decode-failed', message, { cause });

/**
 * @param typed the file says it is SVG; else it only looked like XML, and may be something else
 * @param notes warnings of the conversion; 'svg-external-lost' is added once
 */
export async function openSvg(source: Blob, typed: boolean, resize: ResizeOptions | undefined, notes: ConvertWarning[], cause: unknown): Promise<ImageBitmap> {
  const bytes = new Uint8Array(await source.arrayBuffer());
  const read = (encoding: string): string => new TextDecoder(encoding).decode(bytes);
  let text = read(bytes[0] == 0xff && bytes[1] == 0xfe ? 'utf-16le' : bytes[0] == 0xfe && bytes[1] == 0xff ? 'utf-16be' : 'utf-8');
  // An encoding named in the XML declaration, as old editors wrote ISO-8859-1.
  const named = /^\s*<\?xml[^>]*encoding=["']([\w.:-]+)/.exec(text)?.[1];
  if (named && !/^utf-?(8|16)$/i.test(named)) {
    try {
      text = read(named);
    } catch {
      // An unknown name: stay with UTF-8.
    }
  }
  const other = (): ImageRecodeError => failed('The browser could not read this file as an image.', cause);
  const svg = /<svg[\s>]/.test(text);
  if (!typed && !svg) throw other();
  if (typeof document != 'object' || typeof DOMParser != 'function') {
    throw failed('An SVG can be converted on a page only, not in a worker: drawing it needs an <img>.');
  }
  const tree = new DOMParser().parseFromString(text, 'image/svg+xml');
  const root = tree.documentElement;
  const broken = tree.getElementsByTagName('parsererror')[0];
  if (broken || root.localName != 'svg') {
    // XML of another kind, or HTML with a drawing in it.
    if (!typed && root.localName != 'svg' && !broken) throw other();
    throw failed(broken ? `The SVG is not well-formed XML: ${((broken.querySelector('div') ?? broken).textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)}` : 'The SVG has no <svg> element at its root.');
  }
  if (root.namespaceURI != SVG) {
    throw failed('The <svg> element has no xmlns="http://www.w3.org/2000/svg": browsers do not draw such a file.');
  }

  // Pictures and parts kept in other files are not loaded for an <img>; Chrome draws a broken-picture sign in their place.
  const all = [...tree.querySelectorAll('*')];
  const target = new Map<Element, Element>();
  for (const element of all) {
    const name = element.namespaceURI == SVG ? element.localName : '';
    const link = (element.getAttribute('href') ?? element.getAttributeNS(XLINK, 'href'))?.trim();
    if (!link || !/^(image|feImage|use)$/.test(name)) continue;
    if (link[0] == '#') {
      const part = name == 'use' && tree.getElementById(link.slice(1));
      if (part) target.set(element, part);
    } else if (name == 'use' || !/^data:/i.test(link)) {
      // Not in this file, and not a picture written into it.
      element.remove();
      if (!notes.includes('svg-external-lost')) notes.push('svg-external-lost');
    }
  }
  // What `use` copies, copies of copies included. A part that holds itself counts once: browsers do not draw it.
  const sizes = new Map<Element, number>();
  const expanded = (element: Element): number => {
    let size = sizes.get(element);
    if (size === undefined) {
      sizes.set(element, 0);
      size = 1;
      for (const child of element.children) size += expanded(child);
      const part = target.get(element);
      if (part) size += expanded(part);
      sizes.set(element, (size = Math.min(size, 2 * MAX_COPIES + all.length)));
    }
    return size;
  };
  let copies: number;
  try {
    copies = expanded(root) - all.length;
  } catch {
    copies = Infinity; // nested too deep to walk
  }
  if (copies > MAX_COPIES) {
    throw new ImageRecodeError('too-large', `The SVG copies its parts with <use> more than ${MAX_COPIES} times: a browser would stand still while drawing it.`);
  }

  const own = sizeOf(root.getAttribute('width'), root.getAttribute('height'), root.getAttribute('viewBox'));
  const [width, height] = drawnSize(own.width, own.height, resize);
  // The size of the result goes into the file: the browser then draws the vectors at that size, and
  // the part that 'cover' takes is counted in the same pixels. A viewBox is what makes the content follow.
  if (!own.box) root.setAttribute('viewBox', `0 0 ${own.width} ${own.height}`);
  root.setAttribute('width', `${width}`);
  root.setAttribute('height', `${height}`);
  const file = new XMLSerializer().serializeToString(tree);
  // Chrome lets nobody read a canvas after an SVG with foreignObject from a blob: address was drawn on it; from data: it does.
  const inline = /foreignObject/.test(file);
  const url = inline ? `data:image/svg+xml,${encodeURIComponent(file)}` : URL.createObjectURL(new Blob([file], { type: 'image/svg+xml' }));

  // In the page, inside a block that is light whatever the system is set to: a picture
  // that follows `prefers-color-scheme` comes out the same for everyone. Hidden from the page's styles too.
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;width:0;height:0;overflow:hidden;visibility:hidden;color-scheme:only light';
  const image = document.createElement('img');
  (host.attachShadow ? host.attachShadow({ mode: 'closed' }) : host).append(image);
  try {
    document.documentElement.append(host);
    try {
      // Events, not requestAnimationFrame or a timer: those stand still in a tab in the background.
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = reject;
        image.src = url;
      });
    } catch (error) {
      throw failed(`The browser could not draw this SVG. Under a Content-Security-Policy, img-src has to allow ${inline ? 'data: (the SVG has a foreignObject)' : 'blob:'}.`, error);
    }
    const tooLarge = (error?: unknown): ImageRecodeError => new ImageRecodeError('too-large', `The browser could not create a ${width}x${height} canvas.`, { cause: error });
    let canvas: OffscreenCanvas | HTMLCanvasElement;
    let context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
    const alpha = (): number => context.getImageData(0, 0, 1, 1).data[3];
    try {
      canvas = typeof OffscreenCanvas == 'function' ? new OffscreenCanvas(width, height) : Object.assign(document.createElement('canvas'), { width, height });
      context = canvas.getContext('2d') as typeof context;
      // A canvas too large for the browser takes every drawing without a word and stays empty: one pixel tells.
      context.fillRect(0, 0, 1, 1);
      if (!alpha()) throw tooLarge();
    } catch (error) {
      // No context, or a size that is no canvas size at all.
      throw tooLarge(error);
    }
    context.clearRect(0, 0, 1, 1);
    // Asking for the layout makes the browser work out the styles now, the colour scheme with them.
    void image.offsetWidth;
    context.drawImage(image, 0, 0, width, height);
    try {
      alpha();
    } catch (error) {
      throw failed('The browser does not let a page read this SVG once it is drawn.', error);
    }
    try {
      return 'transferToImageBitmap' in canvas ? canvas.transferToImageBitmap() : await createImageBitmap(canvas);
    } catch (error) {
      throw tooLarge(error);
    }
  } finally {
    host.remove();
    if (!inline) URL.revokeObjectURL(url);
  }
}
