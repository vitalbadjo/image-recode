// Minimal static server for the manual browser check: `npm run manual`.
// Serves the repository folder on localhost only. No dependencies.
//   node scripts/serve.mjs [folder]   serve another folder (its index.html at /)
//   CSP=1 node scripts/serve.mjs      add a strict Content-Security-Policy
//                                     (scripts and workers from this origin only)

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const custom = process.argv[2];
const root = custom ? resolve(custom) + sep : fileURLToPath(new URL('..', import.meta.url));
const home = custom ? 'index.html' : 'test/browser/manual.html';
const port = Number(process.env.PORT) || 4173;
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
};

createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
  const file = normalize(join(root, path === '/' ? home : path));
  if (!file.startsWith(root + (root.endsWith(sep) ? '' : sep)) && file !== root) {
    res.writeHead(403).end('forbidden');
    return;
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404).end('not found');
    return;
  }
  const headers = {
    'Content-Type': types[extname(file)] ?? 'application/octet-stream',
    'Cache-Control': 'no-store',
  };
  if (process.env.CSP) {
    headers['Content-Security-Policy'] = "default-src 'self'; script-src 'self'; worker-src 'self'; img-src 'self' blob:";
  }
  res.writeHead(200, headers);
  createReadStream(file).pipe(res);
}).listen(port, '127.0.0.1', () => {
  console.log(`Serving ${root} at http://localhost:${port}/`);
});
