// Who may show the deployed web client in a frame. The client's pages may be
// framed by no page at all; Element Call, which the client shows in a frame
// of its own origin, may be framed by the client and by no other site. Runs
// a build (`npm run build` first) behind a server that sends the headers the
// build's `_headers` file gives each path, as the host does, and a second
// server, on another port and so another origin, that plays another site.
// Needs no homeserver.

import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright-core';
import { serveDist } from './support/dist-server.mjs';

const port = Number(process.env.FRAMES_PORT ?? 8097);
const otherPort = port + 1;
const dist = fileURLToPath(new URL('../dist', import.meta.url));
const app = `http://127.0.0.1:${port}`;
const elsewhere = `http://127.0.0.1:${otherPort}`;

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const stop = await serveDist(dist, port);
const other = http.createServer((_, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end('<!doctype html><title>another site</title><body></body>');
});
await new Promise((resolve) => {
  other.listen(otherPort, '127.0.0.1', () => resolve(undefined));
});
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

/** Frames `src` in the page and says whether its document loaded there. */
const frame = (page, src) =>
  page.evaluate(
    (address) =>
      new Promise((resolve) => {
        const element = document.createElement('iframe');
        const timer = setTimeout(() => resolve('no load event'), 20_000);
        element.addEventListener('load', () => {
          clearTimeout(timer);
          // A refused frame holds the browser's error page, of no origin the
          // parent may read; an allowed one of the same origin is readable.
          let where;
          try {
            where = element.contentWindow.location.href;
          } catch {
            where = 'refused';
          }
          resolve(where);
        });
        element.src = address;
        document.body.append(element);
      }),
    src
  );

/**
 * Frames `src` from a page of another origin and answers with the address
 * and title of what the frame holds; a frame the browser refused holds its
 * error page instead.
 */
const frameElsewhere = async (page, src) => {
  await page.evaluate(
    (address) =>
      new Promise((resolve) => {
        const element = document.createElement('iframe');
        const timer = setTimeout(resolve, 20_000);
        element.addEventListener('load', () => {
          clearTimeout(timer);
          resolve();
        });
        element.src = address;
        document.body.append(element);
      }),
    src
  );
  const framed = page
    .frames()
    .filter((f) => f !== page.mainFrame())
    .pop();
  return framed
    .evaluate(() => `${document.location.href} ${document.title}`)
    .catch((e) => `unreadable: ${e.message.split('\n')[0]}`);
};

try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const refusals = [];
  page.on('console', (message) => {
    if (/frame-ancestors|X-Frame-Options/.test(message.text())) refusals.push(message.text());
  });

  // A page of the client's own origin, standing in for the client.
  await page.goto(`${app}/manifest.json`);

  // Element Call loads in the client's frame, at every address it has.
  // eslint-disable-next-line no-restricted-syntax
  for (const path of [
    '/public/element-call/index.html',
    '/public/element-call/',
    '/public/element-call',
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const where = await frame(page, `${app}${path}`);
    console.log(`element call ${path} in the client: ${where}`);
    assert.match(where, /^http:\/\/127\.0\.0\.1:\d+\/public\/element-call\//, path);
    // It is Element Call's own document, and its scripts ran in the frame:
    // the client's page in its place would load at that address as well.
    // eslint-disable-next-line no-await-in-loop
    const booted = await page
      .frames()
      .filter((f) => f !== page.mainFrame())
      .pop()
      .waitForFunction(
        () =>
          document.title === 'Element Call' &&
          (document.getElementById('root')?.childElementCount ?? 0) > 0,
        null,
        { timeout: 20_000 }
      )
      .then(
        () => 'booted',
        (e) => `not booted: ${e.message.split('\n')[0]}`
      );
    console.log(`element call ${path} started: ${booted}`);
    assert.equal(booted, 'booted', path);
  }
  // The client itself is framed by no page, not even one of its own.
  const self = await frame(page, `${app}/`);
  console.log(`the client in the client: ${self}`);
  assert.notEqual(self, `${app}/`);

  // Another site frames neither.
  const site = await context.newPage();
  site.on('console', (message) => {
    if (/frame-ancestors|X-Frame-Options/.test(message.text())) refusals.push(message.text());
  });
  await site.goto(`${elsewhere}/`);
  // eslint-disable-next-line no-restricted-syntax
  for (const path of ['/public/element-call/index.html', '/']) {
    // eslint-disable-next-line no-await-in-loop
    const held = await frameElsewhere(site, `${app}${path}`);
    console.log(`${path} in another site: ${held}`);
    assert.doesNotMatch(held, new RegExp(`^${app}/`), path);
  }
  console.log(`refusals the browser reported: ${refusals.length}`);
  console.log('frames: ok');
} finally {
  await browser.close();
  await stop();
  other.close();
}
