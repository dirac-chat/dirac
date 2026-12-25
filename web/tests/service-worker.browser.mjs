// The service worker of the web client (`src/sw.ts`), as it is built, on a
// page of its own beside a homeserver played here: which media requests get
// which account's token, a token that ran out, a homeserver that is busy, a
// file that is not uploaded yet, and a page that was loaded past the worker.
// The account's worker, which holds the tokens, is played by the page. And the
// notifications that pages leave to it, and what a click on one opens.

import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { isChromium, openHarnessBrowser } from './support/harnessBrowser.mjs';
import { eventually } from './support/mainView.mjs';
import { encodePng } from './support/png.mjs';

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEDIA = '/_matrix/client/v1/media';

/** The worker as one classic script, as the app's build makes it. */
const workerScript = async () => {
  const [made] = [
    await build({
      configFile: false,
      root: web,
      publicDir: false,
      logLevel: 'error',
      build: {
        write: false,
        lib: { entry: path.join(web, 'src/sw.ts'), formats: ['iife'], name: 'worker' },
      },
    }),
  ].flat();
  return /** @type {any} */ (made).output[0].code;
};

const listen = (handler) =>
  new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });

const PICTURE = encodePng(8, 8, () => [40, 120, 200, 255]);
/** What the homeserver was asked: the address, and the token it came with. */
let asked = [];
/** How it answers a file, by its ID; without one, the picture. */
const answers = new Map();

const script = await workerScript();
const app = await listen((request, response) => {
  if (request.url === '/sw.js') {
    response.writeHead(200, { 'Content-Type': 'text/javascript' });
    response.end(script);
    return;
  }
  response.writeHead(200, { 'Content-Type': 'text/html' });
  response.end('<!DOCTYPE html><title>Media</title>');
});
const homeserver = await listen((request, response) => {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization',
  };
  if (request.method === 'OPTIONS') {
    response.writeHead(200, cors);
    response.end();
    return;
  }
  const token = request.headers.authorization?.replace('Bearer ', '') ?? 'none';
  asked.push(`${request.url} ${token}`);
  const id = new URL(request.url, 'http://here').pathname.split('/').at(-1);
  const { status = 200, headers = {} } = answers.get(id)?.(token) ?? {};
  response.writeHead(status, { ...cors, 'Content-Type': 'image/png', ...headers });
  response.end(status === 200 ? PICTURE : '{}');
});

/** Writes the media sessions the worker reads, in place of those there. */
const sessions = (page, rows) =>
  page.evaluate(
    (all) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('dirac-sw', 2);
        open.onupgradeneeded = () =>
          open.result.createObjectStore('media_sessions', { keyPath: 'slot' });
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const change = open.result.transaction('media_sessions', 'readwrite');
          change.objectStore('media_sessions').clear();
          all.forEach((row) => change.objectStore('media_sessions').put(row));
          change.oncomplete = () => {
            open.result.close();
            resolve(undefined);
          };
        };
      }),
    rows
  );

/** How wide the picture at an address is once it is there; 0 when it cannot be shown. */
const show = (page, url) =>
  page.evaluate(
    (src) =>
      new Promise((resolve) => {
        const image = new Image();
        image.onload = () => resolve(image.naturalWidth);
        image.onerror = () => resolve(0);
        image.src = src;
      }),
    url
  );

/** The address of a file for an account's sign-in. */
const file = (id, slot, signIn) =>
  `${homeserver.origin}${MEDIA}/download/example.org/${id}` +
  (slot ? `?dirac_account=${slot}&dirac_signin=${signIn}` : '');

const browser = await openHarnessBrowser(process.env.MAIN_VIEW_TEST_BROWSER ?? 'msedge');
const context = await browser.newContext();
const page = await context.newPage();
const plain = (id) => `${MEDIA}/download/example.org/${id}`;

try {
  await page.goto(`${app.origin}/`);
  await page.evaluate(async () => {
    const taken = new Promise((resolve) => {
      navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
    });
    await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await taken;
  });
  const row = (slot, signIn, accessToken) => ({
    slot,
    signIn,
    baseUrl: homeserver.origin,
    accessToken,
  });
  await sessions(page, [row('one', 'in-1', 'token-one'), row('two', 'in-2', 'token-two')]);

  // Each account's own token, and nothing of the app's own in the address.
  assert.equal(await show(page, file('first', 'one', 'in-1')), 8);
  assert.equal(await show(page, file('second', 'two', 'in-2')), 8);
  assert.deepEqual(asked, [`${plain('first')} token-one`, `${plain('second')} token-two`]);

  // The browser is told to keep none of it.
  assert.equal(
    await page.evaluate(
      async (url) => (await fetch(url)).headers.get('Cache-Control'),
      file('first', 'one', 'in-1')
    ),
    'no-store'
  );

  // A request that names no account, or a sign-in that ended.
  asked = [];
  await show(page, file('third'));
  await show(page, file('fourth', 'one', 'in-0'));
  assert.deepEqual(asked, [`${plain('third')} none`, `${plain('fourth')} none`]);

  // A homeserver that is busy is asked again, and the picture comes.
  asked = [];
  let busy = 1;
  answers.set('busy', () => {
    busy -= 1;
    return busy < 0 ? {} : { status: 429, headers: { 'Retry-After': '1' } };
  });
  assert.equal(await show(page, file('busy', 'one', 'in-1')), 8);
  assert.equal(asked.length, 2);
  // One that is not there is asked for once.
  asked = [];
  answers.set('gone', () => ({ status: 404 }));
  assert.equal(await show(page, file('gone', 'one', 'in-1')), 0);
  assert.equal(asked.length, 1);

  // A picture sent under the name of another kind still shows.
  answers.set('misnamed', () => ({ headers: { 'Content-Type': 'image/svg+xml' } }));
  assert.equal(await show(page, file('misnamed', 'one', 'in-1')), 8);

  // A token that ran out: the account's worker renews it, and the same
  // request goes again with the new one.
  asked = [];
  answers.set('late', (token) => (token === 'token-new' ? {} : { status: 401 }));
  await page.evaluate(() => {
    const channel = new BroadcastChannel('dirac-media-one');
    Object.assign(window, { renewals: [] });
    channel.onmessage = ({ data }) => {
      if (data.t === 'get') {
        const bytes = Uint8Array.from([80, 105, 101, 114]);
        channel.postMessage({
          t: 'got',
          id: data.id,
          ok: data.mediaId === 'waiting',
          data: bytes,
          mimeType: 'text/plain',
        });
      }
      if (data.t !== 'renew') return;
      /** @type {any} */ (window).renewals.push(`${data.signIn} ${data.refused}`);
      const open = indexedDB.open('dirac-sw', 2);
      open.onsuccess = () => {
        const change = open.result.transaction('media_sessions', 'readwrite');
        const store = change.objectStore('media_sessions');
        const kept = store.get('one');
        kept.onsuccess = () => store.put({ ...kept.result, accessToken: 'token-new' });
        change.oncomplete = () => {
          open.result.close();
          channel.postMessage({ t: 'renewed', id: data.id });
        };
      };
    };
  });
  assert.equal(await show(page, file('late', 'one', 'in-1')), 8);
  assert.deepEqual(asked, [`${plain('late')} token-one`, `${plain('late')} token-new`]);
  assert.deepEqual(await page.evaluate(() => /** @type {any} */ (window).renewals), [
    'in-1 token-one',
  ]);

  // A file that waits to be sent comes from the account's worker alone.
  asked = [];
  const waiting = (id) =>
    page.evaluate(async (url) => {
      const answer = await fetch(url);
      return [answer.status, answer.headers.get('Content-Type'), await answer.text()];
    }, `${homeserver.origin}${MEDIA}/download/send-queue.localhost/${id}?dirac_account=one&dirac_signin=in-1`);
  assert.deepEqual(await waiting('waiting'), [200, 'text/plain', 'Pier']);
  assert.deepEqual((await waiting('unknown'))[0], 404);
  assert.deepEqual(asked, []);

  // Signed out: the next picture goes without the token that was there.
  await sessions(page, [row('two', 'in-2', 'token-two')]);
  await show(page, file('fifth', 'one', 'in-1'));
  assert.deepEqual(asked, [`${plain('fifth')} none`]);

  // A page the worker does not have yet is taken over when it asks.
  const claimed = await page.evaluate(async () => {
    const { active } = await navigator.serviceWorker.ready;
    active.postMessage({ type: 'claim' });
    return !!navigator.serviceWorker.controller;
  });
  assert.equal(claimed, true);
  // Everything else on the page is none of its business.
  assert.equal(await page.evaluate(async () => (await fetch('/anything')).status), 200);

  console.log('Every media request goes out as the account it is for, or without a token.');

  // Playwright reaches into a service worker in Chromium alone.
  if (isChromium(browser)) {
    await context.grantPermissions(['notifications'], { origin: app.origin });
    const [worker] = context.serviceWorkers();
    await worker.evaluate(() => {
      const scope = /** @type {any} */ (self);
      scope.opened = [];
      scope.clients.openWindow = async (url) => {
        scope.opened.push(url);
      };
      if (scope.Notification.permission === 'granted') return;
      // Chromium's headless shell has no notifications: these are played.
      let there = [];
      scope.registration.showNotification = async (title, options) => {
        const one = { ...options, title };
        one.close = () => {
          there = there.filter((other) => other !== one);
        };
        there.push(one);
      };
      scope.registration.getNotifications = async (filter) =>
        there.filter((one) => !filter || one.tag === filter.tag);
    });
    /** What the notifications on the screen say. */
    const shown = () =>
      worker.evaluate(async () => {
        const all = await /** @type {any} */ (self).registration.getNotifications();
        return all.map(({ title, body, tag }) => [title, body, tag]);
      });
    const opens = { account: '@me:example.org', opens: 'room', roomId: '!pier', eventId: '$tide' };
    const leave = (titles) =>
      page.evaluate(
        async ({ named, data }) => {
          const { active } = await navigator.serviceWorker.ready;
          const { port1, port2 } = new MessageChannel();
          const knows = new Promise((resolve) => {
            port1.onmessage = (event) => resolve(event.data);
          });
          active.postMessage({ type: 'knowsNotices' }, [port2]);
          active.postMessage({
            type: 'showNotices',
            notices: named.map((title) => ({ title, options: { body: 'High', tag: title, data } })),
          });
          return knows;
        },
        { named: titles, data: opens }
      );
    // Those of a page that closes stay.
    assert.equal(await leave(['Pier', 'Quay']), true);
    await eventually(
      async () => (await shown()).sort(),
      [
        ['Pier', 'High', 'Pier'],
        ['Quay', 'High', 'Quay'],
      ]
    );

    const opened = () => worker.evaluate(() => /** @type {any} */ (self).opened);
    const click = (title) =>
      worker.evaluate(async (tag) => {
        const scope = /** @type {any} */ (self);
        const [notification] = await scope.registration.getNotifications({ tag });
        const event = new Event('notificationclick');
        scope.dispatchEvent(Object.assign(event, { notification, waitUntil: () => undefined }));
      }, title);

    // A page that takes the click gets it, and no other one is opened.
    await page.evaluate(() => {
      Object.assign(window, { told: [], takes: true });
      navigator.serviceWorker.addEventListener('message', ({ data, ports }) => {
        const at = /** @type {any} */ (window);
        at.told.push(data);
        if (at.takes) ports[0].postMessage(true);
      });
    });
    const told = () => page.evaluate(() => /** @type {any} */ (window).told);
    await click('Pier');
    await eventually(told, [{ type: 'noticeClicked', opens }]);
    await page.waitForTimeout(1000);
    assert.deepEqual(await opened(), []);
    assert.deepEqual(await shown(), [['Quay', 'High', 'Quay']], 'it is gone');

    // A page of a version that knows nothing of it leaves it to a new page,
    // whose address says what to open.
    await page.evaluate(() => {
      /** @type {any} */ (window).takes = false;
    });
    await click('Quay');
    await eventually(async () => (await opened()).length, 1);
    const { searchParams } = new URL((await opened())[0]);
    assert.deepEqual(JSON.parse(searchParams.get('notice') ?? ''), opens);
    assert.deepEqual(await shown(), []);
    console.log('A click on a notification opens what it tells of, with a page there or without.');
  }
} finally {
  await browser.close();
  app.server.close();
  homeserver.server.close();
}
