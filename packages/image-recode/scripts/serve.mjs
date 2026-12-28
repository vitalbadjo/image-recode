// Minimal static server for the manual browser check: `npm run manual`.
// Serves the repository folder on localhost only. No dependencies.
//   node scripts/serve.mjs [folder]   serve another folder (its index.html at /,
//                                     or the manual page of another package)
//   node scripts/serve.mjs --lan      also answer other devices on the local
//                                     network and print the address to open
//                                     (`npm run manual:lan`, for a phone).
//                                     Serves only the page and the built
//                                     library, on port 4174.
//   node scripts/serve.mjs --lan --https
//                                     the same over https, on port 4175
//                                     (`npm run manual:lan:https`): a phone then
//                                     runs the page as a secure context, with
//                                     WebCodecs and, in Safari 27, with JIT.
//                                     The certificate is self-signed, made by
//                                     the system's openssl on first use and
//                                     kept in node_modules/.cache (not in git):
//                                     the phone warns once, "Show Details",
//                                     then "visit this website".
//   CSP=1 node scripts/serve.mjs      add a strict Content-Security-Policy
//                                     (scripts and workers from this origin only)

import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { networkInterfaces } from 'node:os';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const lan = process.argv.includes('--lan');
const https = process.argv.includes('--https');
const custom = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
const root = custom ? resolve(custom) + sep : fileURLToPath(new URL('..', import.meta.url));
// A package folder opens its manual page, any other folder its index.html.
const home = !custom || (existsSync(join(root, 'test', 'browser', 'manual.html')) && !existsSync(join(root, 'index.html'))) ? 'test/browser/manual.html' : 'index.html';
const port = Number(process.env.PORT) || (https ? 4175 : lan ? 4174 : 4173);
const scheme = https ? 'https' : 'http';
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
  '.mov': 'video/quicktime',
  '.mp4': 'video/mp4',
};

const addresses = Object.entries(networkInterfaces()).flatMap(([name, list]) =>
  (list ?? []).filter((a) => a.family === 'IPv4' && !a.internal).map((a) => ({ name, address: a.address })),
);

/** A self-signed certificate for localhost and this computer's addresses, made again when they change. */
function certificate() {
  const folder = fileURLToPath(new URL('../node_modules/.cache/serve-https/', import.meta.url));
  const names = ['DNS:localhost', 'IP:127.0.0.1', ...addresses.map((a) => `IP:${a.address}`)].join(',');
  const key = join(folder, 'key.pem');
  const cert = join(folder, 'cert.pem');
  const made = join(folder, 'names.txt');
  if (!existsSync(cert) || !existsSync(made) || readFileSync(made, 'utf8') !== names) {
    mkdirSync(folder, { recursive: true });
    // 30 days; macOS has openssl (LibreSSL) in /usr/bin.
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '30', '-keyout', key, '-out', cert, '-subj', '/CN=image-recode test page', '-addext', `subjectAltName=${names}`, '-addext', 'extendedKeyUsage=serverAuth'], { stdio: 'ignore' });
    writeFileSync(made, names);
  }
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

const answer = (req, res) => {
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
};

(https ? createSecureServer(certificate(), answer) : createServer(answer)).listen(port, lan ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`Serving ${root} at ${scheme}://localhost:${port}/`);
  if (!lan) return;
  if (!addresses.length) {
    console.log('No local network address found: is this computer connected to Wi-Fi?');
    return;
  }
  console.log('\nOpen on a phone connected to the same Wi-Fi:');
  for (const { name, address } of addresses) console.log(`  ${scheme}://${address}:${port}/  (${name})`);
  if (addresses.length > 1) console.log('Several addresses: on a Mac the Wi-Fi one is usually en0.');
  if (https) console.log('\nThe certificate is self-signed: the phone warns once. Tap "Show Details", then "visit this website".');
  else console.log('\nPlain http: Safari 27 runs such a page without JIT, and without WebCodecs where the browser asks for a secure page. For real times: npm run manual:lan:https');
  console.log('\nWhile this runs, anyone on the network can open the test page and the built library (dist).');
  console.log('Stop it with Ctrl+C when you are done.');
});
