// Drives the desktop app in browser tabs (backend/host-tauri/src/browser.rs):
// nothing listens before Open in Browser is used; Open in Browser in
// Settings lets one browser in through a one-time token, refused when it is
// used again or missing; the tabs are reached by a name of their own under
// `.localhost`, never as 127.0.0.1 or `localhost`, and their cookie never
// reaches another port of this machine under any other name; a page of
// another site or a name rebound to 127.0.0.1 is refused; two tabs and the
// window show the same account and each other's messages; tabs closed while
// their pictures load stop no other tab's; the tabs say Dirac is not running while the app is
// quit and connect again by themselves when it starts. Settings has no
// switch for them: its "Browser tabs are on" row appears once they have been
// opened, and its Sign Out Browser Tabs, after a confirmation, stops the
// listener and forgets every browser.
//
// It runs as the desktop suite does (desktop.webdriver.mjs: tauri-driver,
// the app built for the test homeservers, fresh app data), with what the
// app opens written to `DIRAC_TEST_OPENED_URLS` (a debug build's stand-in
// for the browser) and a Playwright browser server at `PW_WS` for the tabs.
// That browser does not know the certificate the app makes, so its tabs
// show that HTTP goes on. Another browser server, at `PW_WS_TRUSTING`, has
// the app's home folder and with it the certificate store the app writes
// (NSS): its tabs go on over HTTPS and HTTP/2, with their session and what
// the browser kept for them. With `DIRAC_TEST_HTTPS_ASKS` set, for the app
// too (a debug build), the app asks before it has the system trust the
// certificate, as on Windows and macOS, and the suite answers. The system's
// own question is a file beside that of the opened addresses then: open for
// as long as the suite leaves it there.
// With BACKEND_TEST_URL, a served web client, a new sign-in there asks to be
// verified, and the request comes up in the window and in every tab.
// `DESKTOP_TEST_SCREENSHOTS` gets the Settings rows in light and dark, before
// and after the tabs were opened, and the confirmation.

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer, request } from 'node:http';
import { join, parse } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';
import { closeTabsWhileLoading } from './support/closedTab.mjs';
import { openFirefox } from './support/firefox.mjs';
import { elementId, eventually, webdriver } from './support/webdriver.mjs';
import { device, say, signInPrompt } from './support/homeserver.mjs';

const app = process.env.DIRAC_APP;
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const opened = process.env.DIRAC_TEST_OPENED_URLS;
const pw = process.env.PW_WS;
const pwTrusting = process.env.PW_WS_TRUSTING;
const firefoxPath = process.env.FIREFOX;
const asksHttps = !!process.env.DIRAC_TEST_HTTPS_ASKS;
const shots = process.env.DESKTOP_TEST_SCREENSHOTS;
const data = process.env.XDG_DATA_HOME;
if (!app || !homeserver || accounts.length < 1 || !opened || !pw || !data) {
  console.log(
    'skipped: DIRAC_APP, DIRAC_TEST_HOMESERVER, DIRAC_TEST_ACCOUNTS, DIRAC_TEST_OPENED_URLS, PW_WS and XDG_DATA_HOME are not all set'
  );
  process.exit(0);
}
const PATIENCE = { timeout: 60_000 };
const wd = webdriver(process.env.WEBDRIVER_URL ?? 'http://127.0.0.1:4444');
const browserDir = join(data, 'chat.dirac.dev', 'browser');
const certificateDir = join(data, 'chat.dirac.dev', 'browser-certificate');

const me = await device(homeserver, accounts[0]);
const roomName = `Tabs ${Date.now().toString(36)}`;
const roomId = await me.createRoom({ name: roomName, preset: 'public_chat' });

/** GTK's dark preference, which the app takes as the system's theme. */
const setSystemTheme = (theme) => {
  const config = process.env.XDG_CONFIG_HOME;
  const file = join(config, 'gtk-3.0', 'settings.ini');
  if (theme === 'dark') {
    mkdirSync(join(config, 'gtk-3.0'), { recursive: true });
    writeFileSync(file, '[Settings]\ngtk-application-prefer-dark-theme=1\n');
  } else {
    rmSync(file, { force: true });
  }
};

/** The app's own process (not WebKit's), if it runs. */
const appPid = () => {
  const pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  return pids.find((pid) => {
    try {
      return readlinkSync(`/proc/${pid}/exe`) === app;
    } catch {
      return false;
    }
  });
};

/**
 * The TCP sockets `pid` listens on, as `address:port`, from /proc: the
 * listening rows of /proc/net/tcp and tcp6 whose socket the process holds.
 */
const listening = (pid) => {
  const inodes = new Set();
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    try {
      const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
      const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
      if (inode) inodes.add(inode);
    } catch {
      // Closed meanwhile.
    }
  }
  const found = [];
  for (const table of ['tcp', 'tcp6']) {
    const rows = readFileSync(`/proc/${pid}/net/${table}`, 'utf8').trim().split('\n').slice(1);
    for (const row of rows) {
      const fields = row.trim().split(/\s+/);
      const [address, port] = fields[1].split(':');
      if (fields[3] === '0A' && inodes.has(fields[9])) {
        found.push(`${table === 'tcp' ? address : address.toLowerCase()}:${parseInt(port, 16)}`);
      }
    }
  }
  return found;
};
/**
 * What the app listens on besides WebKit's remote inspector, which WebDriver
 * has it open (`WEBKIT_INSPECTOR_SERVER` in its environment): that one is
 * the test's, never there in use.
 */
const appListening = (pid) => {
  const environ = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
  const inspector = environ
    .filter((entry) => /^WEBKIT_INSPECTOR(_HTTP)?_SERVER=/.test(entry))
    .map((entry) => Number(entry.split(':').pop()));
  return listening(pid).filter(
    (listener) => !inspector.includes(Number(listener.split(':').pop()))
  );
};
const LOOPBACK_V4 = '0100007F';
const LOOPBACK_V6 = '00000000000000000000000001000000';

/** The addresses the app has "opened in the browser" so far. */
const openedUrls = () =>
  existsSync(opened) ? readFileSync(opened, 'utf8').trim().split('\n').filter(Boolean) : [];

/**
 * Keeps `page` from learning that its browser takes the app's certificate,
 * or lets it again.
 */
const holdHttps = (page) => page.route('**/_dirac/secure', (route) => route.abort());
/** Whether a tab that was at `url` had the app's page there, over HTTP. */
const appOverHttp = (url) => url.startsWith('http:') && !url.includes('/_dirac/');
const releaseHttps = (page) => page.unroute('**/_dirac/secure');

/** Resolves every name to loopback, as browsers do `.localhost` names. */
const loopback = (_name, options, callback) =>
  options?.all
    ? callback(null, [{ address: '127.0.0.1', family: 4 }])
    : callback(null, '127.0.0.1', 4);

/** A request of our own making, with any `Host` header. */
const get = (url, headers = {}) =>
  new Promise((resolve, reject) => {
    const req = request(url, { headers, lookup: loopback }, (response) => {
      let body = '';
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () =>
        resolve({ status: response.statusCode, headers: response.headers, body })
      );
    });
    req.on('error', reject);
    req.end();
  });

/** Opens a socket as a page would, and says how the server answered. */
const socketAnswer = (base, headers) =>
  new Promise((resolve, reject) => {
    const req = request(`${base}/_dirac/ws`, {
      lookup: loopback,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        ...headers,
      },
    });
    req.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    req.on('response', (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on('error', reject);
    req.end();
  });

const startSession = () =>
  wd.session({ browserName: 'wry', 'tauri:options': { application: app } });

/** @type {Awaited<ReturnType<typeof startSession>> | undefined} */
let session;
const js = (script, ...args) => session.execute(script, ...args);
const exists = (css) => js('return !!document.querySelector(arguments[0])', css);
const waitFor = (css) => eventually(() => exists(css), { ...PATIENCE, what: css });
const click = (css) =>
  eventually(
    async () => {
      const [element] = await session.find(css);
      if (!element) return undefined;
      try {
        await session.click(element);
      } catch (error) {
        if (String(error.message).includes('stale element reference')) return undefined;
        throw error;
      }
      return true;
    },
    { ...PATIENCE, what: css }
  );
const clickText = async (css, text) => {
  const element = await eventually(
    () =>
      js(
        `return Array.from(document.querySelectorAll(arguments[0]))
           .find((el) => (el.innerText ?? "").trim() === arguments[1]) ?? null`,
        css,
        text
      ),
    { ...PATIENCE, what: `${css} showing ${text}` }
  );
  await session.click(elementId(element));
};
const typeInto = async (css, text) => {
  const [element] = await session.find(css);
  await session.type(element, text);
};

const quit = async () => {
  await session.end();
  await eventually(() => (appPid() ? undefined : true), { ...PATIENCE, what: 'the app to quit' });
};

/** Opens Settings, Desktop, and waits for the Browser section. */
const openDesktopSettings = async () => {
  await click('[data-testid="account-tab"]');
  await clickText('button', 'Desktop');
  await eventually(() => js(`return document.body.innerText.includes('Open in Browser') || null`), {
    ...PATIENCE,
    what: 'the Browser section',
  });
};

/** Captures the Browser section of Settings, Desktop. */
const captureSettings = async (name) => {
  if (!shots) return;
  await js(`
    const title = Array.from(document.querySelectorAll('*'))
      .find((el) => el.children.length === 0 && el.textContent.trim() === 'Browser');
    title?.scrollIntoView({ block: 'start' });`);
  await new Promise((resolve) => {
    setTimeout(resolve, 500);
  });
  writeFileSync(join(shots, `${name}.png`), await session.screenshot());
};

/** What the Browser section of Settings, Desktop shows. */
const browserSection = () =>
  js(`
    const title = Array.from(document.querySelectorAll('*'))
      .find((el) => el.children.length === 0 && el.textContent.trim() === 'Browser');
    const section = title?.parentElement;
    return {
      text: section?.innerText ?? '',
      switches: section?.querySelectorAll('[role="switch"], input[type="checkbox"]').length ?? -1,
      on: !!document.querySelector('[data-testid="browser-tabs-on"]'),
    };`);

const pressOpenInBrowser = async () => {
  const before = openedUrls().length;
  await clickText('button', 'Open in Browser');
  return eventually(() => openedUrls()[before], { ...PATIENCE, what: 'the opening address' });
};

const question = '[data-testid="browser-https-question"]';
const failure = '[data-testid="browser-tabs-failed"]';

/**
 * Open in Browser where the system asks about the certificate: the app
 * asks first, closing the question opens nothing, and a no opens the
 * browser over HTTP and is kept. Resolves with the opened address.
 */
const openDecliningHttps = async () => {
  await clickText('button', 'Open in Browser');
  await waitFor(question);
  if (shots) writeFileSync(join(shots, 'https-question.png'), await session.screenshot());
  await click(`${question} button[aria-label="Cancel"]`);
  await eventually(async () => ((await exists(question)) ? undefined : true), {
    ...PATIENCE,
    what: 'the question about HTTPS to close',
  });
  assert.deepEqual(openedUrls(), [], 'closing the question opened the browser');
  assert.deepEqual(appListening(appPid()), [], 'closing the question started a listener');
  await clickText('button', 'Open in Browser');
  await waitFor(question);
  await clickText(`${question} button`, 'Not Now');
  return eventually(() => openedUrls()[0], { ...PATIENCE, what: 'the opening address' });
};

/** The system's question: noted each time, and open while `hold` is there. */
const system = join(parse(opened).dir, parse(opened).name);
const timesAsked = () =>
  existsSync(`${system}.asked`)
    ? readFileSync(`${system}.asked`, 'utf8').trim().split('\n').length
    : 0;

/**
 * Opens the system's question with `ask`, and asks for the browser again
 * twice while it is open, as the tray does and as Settings does: no question
 * comes, of the app's or the system's, and nothing opens before the answer.
 * Resolves with the addresses opened then.
 */
const openAgainWhileAsked = async (ask, expected) => {
  const before = { urls: openedUrls().length, asked: timesAsked() };
  writeFileSync(`${system}.question`, '');
  try {
    await ask();
    await eventually(() => timesAsked() > before.asked || undefined, {
      ...PATIENCE,
      what: "the system's question",
    });
    await js(`window.again = Promise.all([1, 2].map(() =>
      window.__TAURI_INTERNALS__.invoke('browser_tabs_open', {})));`);
    const until = Date.now() + 1500;
    while (Date.now() < until) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await exists(question), false, 'the app asked again while the system asks');
      assert.equal(openedUrls().length, before.urls, 'the browser opened before the answer');
    }
  } finally {
    rmSync(`${system}.question`, { force: true });
  }
  await eventually(() => openedUrls().length >= before.urls + expected || undefined, {
    ...PATIENCE,
    what: 'the browser to open after the answer',
  });
  await session.executeAsync('window.again.then(() => arguments[0](true), arguments[0])');
  assert.equal(await exists(question), false, 'the app asked again after the answer');
  assert.equal(openedUrls().length, before.urls + expected, 'the browser opened too often');
  assert.equal(timesAsked(), before.asked + 1, 'the system was asked twice');
};

/**
 * How many of the app's certificates are in the list Chromium reads on
 * Linux (`trust.rs`).
 */
const trustedCertificates = () => {
  const old = join(process.env.HOME ?? '', '.pki/nssdb');
  const list = join(existsSync(old) ? old : join(data, 'pki/nssdb'), 'cert9.db');
  if (!existsSync(list)) return 0;
  const db = new DatabaseSync(list, { readOnly: true });
  try {
    // a0: what it is (1: a certificate), a3: its label.
    const found = db
      .prepare(
        `SELECT count(*) AS count FROM nssPublic
         WHERE a0 = x'00000001' AND CAST(a3 AS TEXT) LIKE 'Dirac browser tabs%'`
      )
      .get();
    return Number(found?.count);
  } finally {
    db.close();
  }
};

const notRunning = (page) =>
  page.getByText('Dirac is not running. This tab connects again when Dirac starts.');

const run = async () => {
  setSystemTheme('light');
  session = await startSession();
  const pid = await eventually(appPid, { what: "the app's process" });

  // Never used: no listener, no port, nothing kept.
  await eventually(() => exists('input[name="usernameInput"]'), {
    ...PATIENCE,
    what: 'the login page',
  });
  assert.deepEqual(appListening(pid), [], 'the app listens before Open in Browser was used');
  assert.equal(existsSync(browserDir), false, 'the browser tabs folder exists before use');
  console.log('PASS nothing listens before Open in Browser');

  // The window signs in.
  await js('location.hash = arguments[0]', `#/login/${encodeURIComponent(homeserver)}/`);
  await eventually(
    () =>
      js(
        `return !!document.querySelector('input[name="usernameInput"]') &&
           Array.from(document.querySelectorAll('input')).some((i) => i.value === arguments[0]) &&
           !document.body.innerText.includes('Looking for homeserver') && !document.querySelector('[aria-label="Looking for homeserver"]') || null`,
        homeserver
      ),
    { ...PATIENCE, what: "the homeserver's login form" }
  );
  await typeInto('input[name="usernameInput"]', accounts[0].user);
  await typeInto('input[name="passwordInput"]', accounts[0].password);
  await click('button[type="submit"]');
  await waitFor(`[data-room-id="${roomId}"]`);
  assert.deepEqual(appListening(pid), [], 'signing in started a listener');

  // Open in Browser from Settings: a listener on loopback alone.
  await openDesktopSettings();
  const before = await browserSection();
  assert.equal(before.switches, 0, 'the Browser section has a switch');
  assert.equal(before.on, false, 'browser tabs are on before they were opened');
  await captureSettings('settings-browser-light-off');
  let first = asksHttps ? await openDecliningHttps() : await pressOpenInBrowser();
  const { port } = new URL(first);
  const listeners = appListening(pid);
  assert.ok(listeners.length >= 1, 'no listener after Open in Browser');
  for (const listener of listeners) {
    const [address, at] = listener.split(':');
    assert.equal(Number(at), Number(port), `a listener on another port: ${listener}`);
    assert.ok(
      [LOOPBACK_V4, LOOPBACK_V6].includes(address),
      `a listener beyond loopback: ${listener}`
    );
  }
  assert.equal(
    JSON.parse(readFileSync(join(browserDir, 'browser.json'), 'utf8')).port,
    Number(port)
  );
  await eventually(async () => (await browserSection()).on || undefined, {
    ...PATIENCE,
    what: 'the "Browser tabs are on" row',
  });
  const after = await browserSection();
  assert.equal(after.switches, 0, 'the Browser section has a switch');
  assert.ok(after.text.includes(`port ${port}`), `no port in: ${after.text}`);
  assert.ok(after.text.includes('Sign Out Browser Tabs'), `no sign-out in: ${after.text}`);
  await captureSettings('settings-browser-light-on');
  console.log(`PASS Open in Browser listens on loopback port ${port}: ${listeners.join(', ')}`);

  if (asksHttps) {
    // The no is kept: nothing is asked again, until Settings is.
    await pressOpenInBrowser();
    assert.equal(await exists(question), false, 'the app asked again after a no');
    assert.ok((await browserSection()).text.includes('Tabs use HTTP,'));
    // Both who asked for the browser meanwhile get their tab.
    await openAgainWhileAsked(() => clickText('button', 'Use HTTPS'), 2);
    console.log('PASS the app asks about HTTPS once, and Settings turns it on later');
  }
  await eventually(
    async () => (await browserSection()).text.includes('Tabs use HTTPS,') || undefined,
    { ...PATIENCE, what: 'HTTPS to be on in Settings' }
  );
  assert.equal(trustedCertificates(), 1, "not one certificate of the app's is trusted");
  await captureSettings('settings-browser-light-https');
  if (asksHttps && pwTrusting) {
    // A browser that runs notices a moment after the system does that it can
    // take the certificate (Chrome on Windows: a second). The tab opened
    // meanwhile waits for that, and shows nothing of the app over HTTP.
    const trusting = await chromium.connect(pwTrusting);
    const tab = await trusting.newPage();
    const shown = [];
    tab.on('framenavigated', (frame) => shown.push(frame.url()));
    let asked;
    let refused = 0;
    await tab.route('**/_dirac/secure', (route) => {
      asked ??= Date.now();
      if (Date.now() - asked >= 1000) return route.continue();
      refused += 1;
      return route.abort();
    });
    await tab.goto(await pressOpenInBrowser());
    await tab.waitForURL((url) => url.protocol === 'https:' && url.hash !== '', PATIENCE);
    assert.ok(refused > 0, 'the browser was never asked too early');
    assert.deepEqual(shown.filter(appOverHttp), [], 'the app was shown over HTTP first');
    await trusting.close();
    console.log('PASS the first tab goes on over HTTPS once its browser noticed the certificate');
  }
  // Opened again, the address before it is of no use.
  if (asksHttps) first = await pressOpenInBrowser();

  // The tabs' own name, kept with their sessions: never loopback by address
  // or as `localhost`, whose cookies every port of this machine gets.
  const { hostname: name } = new URL(first);
  assert.match(name, /^dirac-[a-z2-7]{26}\.localhost$/);
  assert.equal(readFileSync(join(browserDir, 'name'), 'utf8').trim(), name);
  const base = `http://${name}:${port}`;
  for (const other of [`127.0.0.1:${port}`, `localhost:${port}`]) {
    // eslint-disable-next-line no-await-in-loop
    const refused = await get(first.replace(`${name}:${port}`, other));
    assert.equal(refused.status, 421, other);
    assert.equal(refused.headers['set-cookie'], undefined);
  }
  console.log('PASS the tabs are reached by their own name alone');

  // The token: once, and never missing.
  const missing = await get(`${base}/_dirac/open`);
  assert.equal(missing.status, 403);
  assert.equal(missing.headers['set-cookie'], undefined);
  const forged = await get(`${base}/_dirac/open?token=not-the-token`);
  assert.equal(forged.status, 403);
  const letIn = await get(first);
  assert.equal(letIn.status, 303);
  const cookie = letIn.headers['set-cookie'][0].split(';')[0];
  assert.ok(cookie.startsWith('dirac-desktop='), cookie);
  const reused = await get(first);
  assert.equal(reused.status, 403, 'a used token let a browser in');
  assert.equal(reused.headers['set-cookie'], undefined);
  console.log('PASS the token is refused when missing, forged or used again');

  // Another site: its page's socket and a name rebound to 127.0.0.1.
  assert.equal(await socketAnswer(base, { Origin: base, Cookie: cookie }), 101);
  assert.equal(await socketAnswer(base, { Origin: 'http://evil.example', Cookie: cookie }), 403);
  assert.equal(await socketAnswer(base, { Origin: base }), 401);
  const rebound = await get(`${base}/`, { Host: `evil.example:${port}`, Cookie: cookie });
  assert.equal(rebound.status, 421);
  console.log('PASS a foreign Origin, a rebound name and a missing cookie are refused');

  // Two tabs and the window.
  const browser = await chromium.connect(pw);
  const context = await browser.newContext();
  const one = await context.newPage();
  await one.goto(await pressOpenInBrowser());
  await one.waitForURL(`${base}/#/**`, PATIENCE);
  assert.equal(
    await one.evaluate(() => window.location.search),
    '',
    'the token stayed in the address'
  );

  // The browser keeps the cookie for the tabs' name alone: another program
  // listening on loopback, which the browser is sent to under any other
  // name, never gets it. (Under the tabs' own name it would, on any port:
  // cookies know no port. That name is what no other program knows.)
  const kept = await context.cookies();
  assert.deepEqual(
    kept.filter((each) => each.name === 'dirac-desktop').map((each) => each.domain),
    [name],
    'the session cookie is kept for another name'
  );
  const seen = [];
  const listener = createServer((req, res) => {
    seen.push({ host: req.headers.host, cookie: req.headers.cookie ?? '' });
    res.end('another program');
  });
  await new Promise((resolve) => {
    listener.listen({ port: 0, host: '127.0.0.1' }, () => resolve(undefined));
  });
  const { port: otherPort } = /** @type {import('node:net').AddressInfo} */ (listener.address());
  const probe = await context.newPage();
  for (const host of [
    `127.0.0.1:${otherPort}`,
    `localhost:${otherPort}`,
    `dirac-other.localhost:${otherPort}`,
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await probe.goto(`http://${host}/`).catch(() => undefined);
  }
  await probe.close();
  listener.close();
  assert.equal(seen.length, 3, `the other program was asked ${seen.length} times`);
  assert.deepEqual(
    seen.filter((each) => each.cookie.includes('dirac-desktop')),
    [],
    'another port got the session cookie'
  );
  console.log('PASS another port of this machine never gets the session cookie');
  const two = await context.newPage();
  await two.goto(`${base}/#/home/`);
  for (const page of [one, two]) {
    // eslint-disable-next-line no-await-in-loop
    await page.locator(`[data-room-id="${roomId}"]`).getByText(roomName).click(PATIENCE);
  }
  await one.getByTestId('room-title').getByText(roomName).waitFor(PATIENCE);
  await two.getByTestId('room-title').getByText(roomName).waitFor(PATIENCE);
  await say(one, 'sent from the first tab');
  await two.getByText('sent from the first tab').waitFor(PATIENCE);
  assert.equal(new URL(one.url()).protocol, 'http:', 'a browser without the certificate moved');
  await js(`location.hash = '#/home/' + encodeURIComponent(arguments[0]) + '/'`, roomId);
  await eventually(
    () => js(`return document.body.innerText.includes('sent from the first tab') || null`),
    { ...PATIENCE, what: "the window to show the first tab's message" }
  );
  await me.send(roomId, 'sent from elsewhere');
  await one.getByText('sent from elsewhere').waitFor(PATIENCE);
  await two.getByText('sent from elsewhere').waitFor(PATIENCE);
  console.log('PASS two tabs and the window show the same account and each other');

  await closeTabsWhileLoading({ context, address: `${base}/manifest.json`, me, other: two });
  console.log('PASS tabs closed while their pictures load stop no other tab');

  // A new sign-in asks to be verified: the window and both tabs show it,
  // and an answer in one takes it from the others.
  if (process.env.BACKEND_TEST_URL) {
    const elsewhere = await browser.newContext();
    await elsewhere.route('**/config.json', (route) =>
      route.fulfill({
        json: {
          defaultHomeserver: 0,
          homeserverList: [homeserver],
          allowCustomHomeservers: false,
          hashRouter: { enabled: true, basename: '/' },
        },
      })
    );
    const fresh = await elsewhere.newPage();
    await fresh.goto(`${process.env.BACKEND_TEST_URL}/#/login/${encodeURIComponent(homeserver)}/`);
    await fresh.locator('input[name="usernameInput"]').fill(accounts[0].user, PATIENCE);
    await fresh.locator('input[name="passwordInput"]').fill(accounts[0].password);
    await fresh.getByRole('button', { name: 'Login', exact: true }).click();
    const asking = signInPrompt(fresh).getByRole('button', { name: 'Use Another Device' });
    await asking.click(PATIENCE);
    const requested = '[data-testid="verification-dialog"][data-phase="requested"]';
    for (const page of [one, two]) {
      // eslint-disable-next-line no-await-in-loop
      await page
        .locator(requested)
        .getByRole('button', { name: 'Accept', exact: true })
        .click({ trial: true, ...PATIENCE });
    }
    await waitFor(requested);
    await one.locator(requested).getByRole('button', { name: 'Decline' }).click(PATIENCE);
    await two.locator(requested).waitFor({ state: 'detached', ...PATIENCE });
    await eventually(async () => ((await exists(requested)) ? undefined : true), {
      ...PATIENCE,
      what: 'the request to leave the window',
    });
    await elsewhere.close();
    console.log('PASS a request to verify comes up in the window and every tab');
  }

  // A browser that takes the certificate.
  let secure;
  let secureName = '';
  if (pwTrusting) {
    const trusting = await chromium.connect(pwTrusting);
    const tabs = await trusting.newContext();
    secure = await tabs.newPage();
    const warnings = [];
    secure.on('requestfailed', (failed) => {
      const why = failed.failure()?.errorText ?? '';
      if (why.includes('CERT')) warnings.push(`${failed.url()}: ${why}`);
    });
    // Held on HTTP first, as before the system took the certificate: what
    // the browser keeps there goes along once it moves.
    await holdHttps(secure);
    await secure.goto(await pressOpenInBrowser());
    await secure.waitForURL(`${base}/#/**`, PATIENCE);
    await secure.locator(`[data-room-id="${roomId}"]`).waitFor(PATIENCE);
    await secure.evaluate(() => localStorage.setItem('suite-kept', '</script>"kept"'));
    await releaseHttps(secure);
    await secure.goto(`${base}/#/home/${encodeURIComponent(roomId)}/`);
    await secure.reload();
    await secure.waitForURL((url) => url.protocol === 'https:' && url.hash !== '', PATIENCE);
    await secure.getByTestId('room-title').getByText(roomName).waitFor(PATIENCE);
    const there = new URL(secure.url());
    assert.equal(there.port, port, 'HTTPS is on another port');
    assert.match(there.hostname, /^[a-z2-7]{26}\.dirac-[a-z2-7]{10}\.localhost$/);
    assert.notEqual(there.hostname, name);
    secureName = there.hostname;
    const page = await secure.evaluate(() => ({
      protocol: performance.getEntriesByType('navigation')[0]?.toJSON().nextHopProtocol,
      kept: localStorage.getItem('suite-kept'),
      secure: window.isSecureContext,
    }));
    assert.deepEqual(page, { protocol: 'h2', kept: '</script>"kept"', secure: true });
    const given = (await tabs.cookies()).find((each) => each.name === '__Host-dirac-desktop');
    assert.equal(given?.domain, there.hostname);
    assert.ok(given?.secure && given.httpOnly, 'the HTTPS cookie is not Secure and HttpOnly');
    await say(secure, 'sent over HTTPS');
    await one.getByText('sent over HTTPS').waitFor(PATIENCE);

    // Opened again, the tab is there without the app over HTTP in between.
    const next = await tabs.newPage();
    const shown = [];
    next.on('framenavigated', (frame) => shown.push(frame.url()));
    await next.goto(await pressOpenInBrowser());
    await next.waitForURL((url) => url.protocol === 'https:' && url.hash !== '', PATIENCE);
    assert.deepEqual(shown.filter(appOverHttp), [], 'the app was shown over HTTP first');
    await closeTabsWhileLoading({
      context: tabs,
      address: `${there.origin}/manifest.json`,
      me,
      other: next,
    });
    await next.close();
    assert.deepEqual(warnings, [], 'the browser refused the certificate');
    console.log('PASS a browser that takes the certificate goes on over HTTPS and HTTP/2');
    await js(`location.hash = '#/home/' + encodeURIComponent(arguments[0]) + '/'`, roomId);
  } else {
    console.log('skipped: HTTPS in a browser that takes the certificate (PW_WS_TRUSTING)');
  }

  // A Firefox that never ran before: its profile, with the list of
  // certificates it goes by, is made after the app's certificate was, and it
  // takes it at once all the same.
  if (firefoxPath) {
    const firefox = await openFirefox(firefoxPath, await pressOpenInBrowser());
    await eventually(
      async () => (await firefox.urls()).some((url) => /^https:.*#\/./.test(url)) || undefined,
      { ...PATIENCE, what: 'the tab in Firefox to be on HTTPS' }
    );
    await firefox.close();
    console.log('PASS a new Firefox goes on over HTTPS');
  } else {
    console.log('skipped: a Firefox as the user has it (FIREFOX)');
  }

  const certificateFile = join(certificateDir, 'https.json');
  const certificate = readFileSync(certificateFile, 'utf8');

  // The app quits: the tabs say so, and nothing listens.
  await quit();
  await notRunning(one).waitFor(PATIENCE);
  await notRunning(two).waitFor(PATIENCE);
  if (secure) await notRunning(secure).waitFor(PATIENCE);
  assert.ok((await get(`${base}/_dirac/session`).catch(() => 'refused')) === 'refused');
  console.log('PASS the tabs say Dirac is not running after it quits');

  // It starts again, now dark: the tabs connect by themselves, nothing pressed.
  setSystemTheme('dark');
  session = await startSession();
  const again = await eventually(appPid, { what: "the app's process" });
  await eventually(() => (appListening(again).length ? true : undefined), {
    ...PATIENCE,
    what: 'the listener to start with the app',
  });
  await notRunning(one).waitFor({ state: 'detached', ...PATIENCE });
  await notRunning(two).waitFor({ state: 'detached', ...PATIENCE });
  await say(two, 'sent after the restart');
  await one.getByText('sent after the restart').waitFor(PATIENCE);
  if (secure) {
    await notRunning(secure).waitFor({ state: 'detached', ...PATIENCE });
    await secure.getByText('sent after the restart').waitFor(PATIENCE);
    assert.equal(new URL(secure.url()).protocol, 'https:');
  }
  await eventually(
    async () =>
      (
        await me.latest(roomId, 5)
      ).some((event) => event.content?.body === 'sent after the restart') || undefined,
    { ...PATIENCE, what: 'the message after the restart on the homeserver' }
  );
  await waitFor(`[data-room-id="${roomId}"]`);
  console.log('PASS the tabs connect again by themselves when Dirac starts');

  // Sign Out Browser Tabs: asked first; a cancel changes nothing, the
  // confirmation leaves no listener, no folder, every browser forgotten.
  await openDesktopSettings();
  await eventually(async () => (await browserSection()).on || undefined, {
    ...PATIENCE,
    what: 'the "Browser tabs are on" row after a restart',
  });
  await captureSettings('settings-browser-dark-on');
  await clickText('button', 'Sign Out Browser Tabs');
  await waitFor('[data-testid="sign-out-browser-tabs"]');
  if (shots)
    writeFileSync(join(shots, 'settings-browser-dark-confirm.png'), await session.screenshot());
  await click('[data-testid="sign-out-browser-tabs"] button[aria-label="Cancel"]');
  await eventually(
    async () => ((await exists('[data-testid="sign-out-browser-tabs"]')) ? undefined : true),
    {
      ...PATIENCE,
      what: 'the confirmation to close',
    }
  );
  assert.ok(appListening(again).length > 0, 'a cancel stopped the listener');
  await clickText('button', 'Sign Out Browser Tabs');
  await clickText('[data-testid="sign-out-browser-tabs"] button', 'Sign Out');
  await eventually(() => (appListening(again).length ? undefined : true), {
    ...PATIENCE,
    what: 'the listener to stop',
  });
  assert.equal(existsSync(browserDir), false, 'the browser tabs folder is kept after turning off');
  await notRunning(one).waitFor(PATIENCE);
  if (secure) {
    await notRunning(secure).waitFor(PATIENCE);
    await secure.context().browser()?.close();
  }
  await eventually(async () => ((await browserSection()).on ? undefined : true), {
    ...PATIENCE,
    what: 'the "Browser tabs are on" row to go',
  });
  await captureSettings('settings-browser-dark-off');
  console.log('PASS Sign Out Browser Tabs stops the listener and forgets the browsers');

  // Off stays off across a start.
  await quit();
  session = await startSession();
  const third = await eventually(appPid, { what: "the app's process" });
  await waitFor(`[data-room-id="${roomId}"]`);
  assert.deepEqual(appListening(third), [], 'the app listens after the tabs were signed out');
  console.log('PASS a start after signing out listens on nothing');

  // The certificate belongs to the installation: the tabs opened next use it
  // too, under another name, and nothing is asked again.
  assert.equal(trustedCertificates(), 1, 'a sign-out changed what the system trusts');
  await openDesktopSettings();
  const anew = await pressOpenInBrowser();
  assert.equal(await exists(question), false, 'the app asked about HTTPS again after a sign-out');
  assert.notEqual(new URL(anew).hostname, name, 'the tabs kept their name through a sign-out');
  await eventually(
    async () => (await browserSection()).text.includes('Tabs use HTTPS,') || undefined,
    { ...PATIENCE, what: 'HTTPS to be on again' }
  );
  assert.equal(readFileSync(certificateFile, 'utf8'), certificate, 'another certificate was made');
  assert.equal(trustedCertificates(), 1);
  if (pwTrusting) {
    const trusting = await chromium.connect(pwTrusting);
    const page = await trusting.newPage();
    await page.goto(anew);
    await page.waitForURL((url) => url.protocol === 'https:' && url.hash !== '', PATIENCE);
    const { hostname } = new URL(page.url());
    const site = (host) => host.slice(host.indexOf('.'));
    assert.equal(site(hostname), site(secureName), 'the tabs are under another site');
    assert.notEqual(hostname, secureName, 'the HTTPS name was kept through a sign-out');
    await page.locator(`[data-room-id="${roomId}"]`).waitFor(PATIENCE);
    await trusting.close();
  }
  console.log('PASS tabs opened after a sign-out use the same certificate, and nothing is asked');

  await browser.close();
  await quit();

  // What the uninstaller runs.
  execFileSync(app, ['--remove-browser-certificate'], { timeout: 30_000 });
  assert.equal(trustedCertificates(), 0, "the app's certificate is still in the system's list");
  assert.equal(existsSync(certificateDir), false, 'the certificate is kept by an uninstall');
  if (asksHttps) {
    session = await startSession();
    await waitFor(`[data-room-id="${roomId}"]`);
    await openDesktopSettings();
    await clickText('button', 'Open in Browser');
    await waitFor(question);
    // One tab, of the one who was asked.
    await openAgainWhileAsked(() => clickText(`${question} button`, 'Continue'), 1);
    assert.equal(trustedCertificates(), 1, "not one certificate of the app's is trusted");
    console.log("PASS Open in Browser while the system's question is open asks nothing again");

    // What the tray menu cannot say comes up in the window.
    await js(`window.__TAURI_INTERNALS__.invoke('plugin:event|emit',
      { event: 'browser-tabs-failed', payload: 'No browser for the tabs.' });`);
    await waitFor(failure);
    assert.ok(
      (await js('return document.querySelector(arguments[0]).innerText', failure)).includes(
        'No browser for the tabs.'
      )
    );
    if (shots) writeFileSync(join(shots, 'browser-failed.png'), await session.screenshot());
    await clickText(`${failure} button`, 'Close');
    await eventually(async () => ((await exists(failure)) ? undefined : true), {
      ...PATIENCE,
      what: 'the reason to close',
    });
    await quit();
    console.log('PASS the window says why the tray menu opened no browser');
  }
  console.log('PASS uninstalling takes the certificate along');
};

try {
  await run();
  console.log('desktop-tabs: all cases passed');
} catch (error) {
  console.error(error);
  if (session && shots) {
    try {
      writeFileSync(join(shots, 'failure.png'), await session.screenshot());
    } catch {
      // The app may be gone.
    }
  }
  const left = appPid();
  if (left) process.kill(Number(left));
  // The browser server's connection would keep a failed run from ending.
  process.exit(1);
}
