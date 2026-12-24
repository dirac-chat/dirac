// Serves a build of the web client the way its host does: every response is
// sent with the headers the build's `_headers` file gives its path, rules
// applied in order (scripts/check-web-dist.mjs reads them as Cloudflare
// does), a folder's address without its slash is redirected to it, and a
// path with no file is answered with the client's index.html, except under
// Element Call's folder: a suite that frames Element Call must find its own
// page there or nothing, never the client's in its place.

import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { extname, join, normalize } from 'node:path';

// The repository's tooling, outside the web client: imported by its address,
// as the suites' type check covers the web client's files alone.
const { effectiveHeaders } = await import(
  new URL('../../../scripts/check-web-dist.mjs', import.meta.url).href
);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

/** Element Call's folder in the build. */
const ELEMENT_CALL = '/public/element-call/';

/**
 * Starts the server on 127.0.0.1 and answers with a function that stops it.
 * `heard`, when given, gets every request it answers.
 */
export const serveDist = async (dir, port, heard = undefined) => {
  const rules = readFileSync(join(dir, '_headers'), 'utf8');
  const server = http.createServer((request, response) => {
    heard?.(request);
    const path = decodeURIComponent(new URL(request.url, 'http://host').pathname);
    effectiveHeaders(rules, path).forEach((value, name) => response.setHeader(name, value));
    const file = normalize(join(dir, path));
    if (!file.startsWith(dir)) {
      response.writeHead(404).end();
      return;
    }
    const folder = existsSync(file) && statSync(file).isDirectory();
    if (folder && !path.endsWith('/')) {
      response.writeHead(307, { Location: `${path}/` }).end();
      return;
    }
    let served = folder ? join(file, 'index.html') : file;
    if (!existsSync(served) || statSync(served).isDirectory()) {
      if (path.startsWith(ELEMENT_CALL)) {
        response.writeHead(404).end();
        return;
      }
      served = join(dir, 'index.html');
    }
    response.setHeader('Content-Type', TYPES[extname(served)] ?? 'application/octet-stream');
    response.end(readFileSync(served));
  });
  await new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(undefined));
  });
  return () =>
    new Promise((resolve) => {
      server.close(resolve);
    });
};
