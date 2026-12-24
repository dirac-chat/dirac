// Which windows keep a hold of each other around the deployed web client. A
// page of another site that opens the client in a window has no hold of it
// once it shows. The windows the client opens itself stay its own: a
// provider's sign-in comes back through sso-return.html, which tells the
// client and closes; one left open is closed by the client where the browser
// lets it. Leaving the page for a provider and coming back keeps what the tab
// remembers, and Back from the provider leads to the client. Other sites are
// not told the client's address, but for the video player that needs its
// origin, and the client's own server still knows a form of the client's page
// as one. Runs a build (`npm run build` first) behind a server that sends the
// headers the build's `_headers` file gives each path, as the host does, and
// a second server, on another port and so another origin, that plays the
// other site and the provider. Needs no homeserver.

import './support/ownHosts.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright-core';
import { serveDist } from './support/dist-server.mjs';

const port = Number(process.env.OPENERS_PORT ?? 8097);
const dist = fileURLToPath(new URL('../dist', import.meta.url));
const app = `http://127.0.0.1:${port}`;
const elsewhere = `http://127.0.0.1:${port + 1}`;
const PATIENCE = { timeout: 20_000 };

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
/** What each server was sent: method, path and headers. */
const sent = { app: [], elsewhere: [] };
const note = (list) => (request) =>
  list.push({ method: request.method, path: request.url, headers: request.headers });
const stop = await serveDist(dist, port, note(sent.app));
// The other site: a page with a link to `?to=`.
const other = http.createServer((request, response) => {
  note(sent.elsewhere)(request);
  const to = new URL(request.url, elsewhere).searchParams.get('to') ?? '';
  response.setHeader('Content-Type', 'text/html');
  response.end(
    `<!doctype html><title>another site</title><a href="${to
      .replaceAll('&', '&amp;')
      .replaceAll('"', '&quot;')}">on</a>`
  );
});
await new Promise((resolve) => {
  other.listen(port + 1, '127.0.0.1', () => resolve(undefined));
});
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const leadingTo = (address) => `${elsewhere}/?to=${encodeURIComponent(address)}`;
/** Waits until the client itself shows in `page`. */
const shown = (page) =>
  page.waitForFunction(
    () => (document.getElementById('root')?.childElementCount ?? 0) > 0,
    null,
    PATIENCE
  );
/** Has `page` open `address` in a window it keeps as `held`: that window's page. */
const openFrom = async (page, address) => {
  // A click a test sends in a page's first moment, or as another window
  // closes, is lost now and then, whatever headers the page came with.
  await page.bringToFront();
  await page.waitForTimeout(1000);
  await page.evaluate((to) => {
    document.addEventListener(
      'click',
      (event) => {
        event.preventDefault();
        event.stopPropagation();
        window.held = window.open(to, 'opened', 'width=500,height=600');
      },
      { once: true, capture: true }
    );
  }, address);
  const [opened] = await Promise.all([
    page.context().waitForEvent('page', PATIENCE),
    page.mouse.click(5, 5),
  ]);
  return opened;
};

const checks = {
  'another site has no hold of the client it opened': async (context) => {
    const site = await context.newPage();
    await site.goto(leadingTo(app));
    // One of its own it does: the check sees a hold where there is one.
    const own = await openFrom(site, `${elsewhere}/`);
    await own.waitForLoadState();
    assert.equal(await site.evaluate(() => window.held.closed), false);
    await own.close();

    const client = await openFrom(site, `${app}/#/login/`);
    await shown(client);
    await site.waitForFunction(() => window.held.closed, null, PATIENCE);
    assert.equal(await client.evaluate(() => window.opener), null);
    await site.evaluate((to) => {
      try {
        window.held.location.href = to;
      } catch {
        // refused as well
      }
    }, `${app}/#/register/`);
    await client.waitForTimeout(300);
    assert.match(client.url(), /#\/login\//);
  },

  'a sign-in window comes back to the client and closes': async (context) => {
    const client = await context.newPage();
    await client.goto(`${app}/#/login/`);
    await shown(client);
    await client.evaluate(() => {
      new BroadcastChannel('dirac-add-account-sso').onmessage = ({ data }) =>
        sessionStorage.setItem('told', JSON.stringify(data));
    });
    const provider = await openFrom(client, 'about:blank');
    await client.evaluate((to) => {
      window.held.opener = null;
      window.held.location.href = to;
    }, leadingTo(`${app}/sso-return.html?attempt=1-2&loginToken=token`));
    await provider.waitForURL(`${elsewhere}/**`, PATIENCE);
    await Promise.all([provider.waitForEvent('close', PATIENCE), provider.click('a')]);
    const told = await client.waitForFunction(() => sessionStorage.getItem('told'), null, PATIENCE);
    assert.deepEqual(JSON.parse(await told.jsonValue()), { attempt: '1-2', loginToken: 'token' });
    await client.waitForFunction(() => window.held.closed, null, PATIENCE);
  },

  'the client closes a sign-in window that is left': async (context) => {
    const client = await context.newPage();
    await client.goto(`${app}/#/login/`);
    await shown(client);
    const closing = (opened) =>
      Promise.all([
        opened.waitForEvent('close', PATIENCE),
        client.evaluate(() => window.held.close()),
      ]);
    // Before it is sent to the provider.
    const blank = await openFrom(client, 'about:blank');
    await client.evaluate(() => {
      window.held.opener = null;
    });
    await closing(blank);
    // Once it went there without an opener, only Firefox lets the client close
    // it, also when it came back and did not close itself.
    if (browserName !== 'firefox') return;
    await context.route('**/sso-return.js', (route) => route.abort());
    const left = await openFrom(client, 'about:blank');
    const provider = leadingTo(`${app}/sso-return.html`);
    await client.evaluate((to) => {
      window.held.opener = null;
      window.held.location.href = to;
    }, provider);
    await left.waitForURL(provider, PATIENCE);
    await left.click('a');
    await left.waitForURL(`${app}/sso-return.html`, PATIENCE);
    await closing(left);
  },

  'the tab keeps what it remembers on its way to a provider and back': async (context) => {
    const client = await context.newPage();
    await client.goto(`${app}/#/login/`);
    await shown(client);
    await client.evaluate(() => sessionStorage.setItem('left-for', 'attempt'));
    const remembered = () => client.evaluate(() => sessionStorage.getItem('left-for'));
    await client.evaluate((to) => window.location.assign(to), leadingTo(`${app}/#/login/`));
    await client.waitForURL(`${elsewhere}/**`, PATIENCE);
    await client.click('a');
    await client.waitForURL(`${app}/**`, PATIENCE);
    await shown(client);
    assert.equal(await remembered(), 'attempt');
    await client.goBack();
    await client.waitForURL(`${elsewhere}/**`, PATIENCE);
    await client.goBack();
    await client.waitForURL(`${app}/**`, PATIENCE);
    await shown(client);
    assert.equal(await remembered(), 'attempt');
  },

  'other sites are not told the address of the client': async (context) => {
    const client = await context.newPage();
    const player = 'https://www.youtube-nocookie.com/embed/abc';
    /** @type {Record<string, string>} */
    let framed = {};
    await context.route('https://www.youtube-nocookie.com/**', async (route) => {
      framed = await route.request().allHeaders();
      await route.fulfill({ contentType: 'text/html', body: 'player' });
    });
    await client.goto(`${app}/?kept=1#/login/`);
    await shown(client);
    await client.evaluate(
      async ({ picture, video }) => {
        const image = new Image();
        const loaded = new Promise((resolve) => {
          image.onerror = resolve;
        });
        image.src = picture;
        await loaded;
        const frame = document.createElement('iframe');
        // As the link previews' player has it.
        frame.referrerPolicy = 'strict-origin-when-cross-origin';
        const there = new Promise((resolve) => {
          frame.onload = resolve;
        });
        frame.src = video;
        document.body.append(frame);
        await there;
      },
      { picture: `${elsewhere}/picture.png`, video: player }
    );
    const picture = sent.elsewhere.find(({ path }) => path === '/picture.png');
    assert.equal(picture.headers.referer, undefined);
    assert.equal(picture.headers.origin, undefined);
    assert.equal(framed.referer, `${app}/`);
  },

  "a form of the client's page comes from its own origin": async (context) => {
    const client = await context.newPage();
    await client.goto(`${app}/#/login/`);
    await shown(client);
    await Promise.all([
      client.waitForURL(`${app}/_dirac/signout`, PATIENCE),
      client.evaluate(() => {
        const form = document.createElement('form');
        form.method = 'post';
        form.action = '/_dirac/signout';
        document.body.append(form);
        form.submit();
      }),
    ]);
    const posted = sent.app.find(({ method }) => method === 'POST');
    assert.equal(posted.path, '/_dirac/signout');
    assert.equal(posted.headers.origin, app);
  },
};

let failed = 0;
try {
  // eslint-disable-next-line no-restricted-syntax
  for (const [name, check] of Object.entries(checks)) {
    // eslint-disable-next-line no-await-in-loop
    const context = await browser.newContext();
    // The sign-in page asks the homeserver it offers.
    // eslint-disable-next-line no-await-in-loop
    await context.route('**/config.json', (route) =>
      route.fulfill({
        json: {
          defaultHomeserver: 0,
          homeserverList: ['suite.example'],
          hashRouter: { enabled: true, basename: '/' },
        },
      })
    );
    try {
      // eslint-disable-next-line no-await-in-loop
      await check(context);
      console.log(`ok   ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${name}\n${error.stack}`);
    } finally {
      // eslint-disable-next-line no-await-in-loop
      await context.close();
    }
  }
} finally {
  await browser.close();
  await stop();
  other.close();
}
if (failed > 0) process.exit(1);
console.log('openers: ok');
