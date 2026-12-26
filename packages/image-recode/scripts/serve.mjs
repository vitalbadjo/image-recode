// Minimal static server for the manual browser check: `npm run manual`.
// Serves the repository folder on localhost only. No dependencies.
//   node scripts/serve.mjs [folder]   serve another folder (its index.html at /,
//                                     or the manual page of another package)
//   node scripts/serve.mjs --lan      also answer other devices on the local
//                                     network and print the address to open
//                                     (`npm run manual:lan`, for a phone).
//                                     Serves only the page and the built
//                                     library, on port 4174.
//   CSP=1 node scripts/serve.mjs      add a strict Content-Security-Policy
//                                     (scripts and workers from this origin only)

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const lan = process.argv.includes('--lan');
const custom = process.argv.slice(2).find((arg) => arg !== '--lan');
const root = custom ? resolve(custom) + sep : fileURLToPath(new URL('..', import.meta.url));
// A package folder opens its manual page, any other folder its index.html.
const home = !custom || (existsSync(join(root, 'test', 'browser', 'manual.html')) && !existsSync(join(root, 'index.html'))) ? 'test/browser/manual.html' : 'index.html';
const port = Number(process.env.PORT) || (lan ? 4174 : 4173);
/** What other devices may read: the manual page, its generated test data and the built library. */
const shared = ['dist', join('test', 'browser'), join('test', 'fixtures')].map((folder) => join(root, folder) + sep);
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
  if (lan && !shared.some((folder) => file.startsWith(folder))) {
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
}).listen(port, lan ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`Serving ${root} at http://localhost:${port}/`);
  if (!lan) return;
  const addresses = Object.entries(networkInterfaces()).flatMap(([name, list]) =>
    (list ?? []).filter((a) => a.family === 'IPv4' && !a.internal).map((a) => `http://${a.address}:${port}/  (${name})`),
  );
  if (!addresses.length) {
    console.log('No local network address found: is this computer connected to Wi-Fi?');
    return;
  }
  console.log('\nOpen on a phone connected to the same Wi-Fi:');
  for (const address of addresses) console.log(`  ${address}`);
  if (addresses.length > 1) console.log('Several addresses: on a Mac the Wi-Fi one is usually en0.');
  console.log('\nWhile this runs, anyone on the network can open the test page and the built library (dist).');
  console.log('Stop it with Ctrl+C when you are done.');
});
