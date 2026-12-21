// The views of the client a suite can run the same assertions in, picked
// by `DIRAC_VIEW`:
//
// - `web`: the web build as its host serves it (`_headers` applied), at
//   `DIRAC_WEB_PORT` (8496), from `DIRAC_SERVER_WEB` (dist), or what
//   `BACKEND_TEST_URL` names, when it is set;
// - `server`: a browser tab of a Dirac server (`DIRAC_SERVER_BIN`, serving
//   `DIRAC_SERVER_WEB`, on `SERVER_TEST_PORT`);
// - `desktopTab`: a browser tab of the desktop app, run as desktop-tabs is
//   (tauri-driver at `WEBDRIVER_URL`, `DIRAC_APP`, `DIRAC_TEST_OPENED_URLS`,
//   a Playwright browser server at `PW_WS`): the window signs in, and Open
//   in Browser gives the tab.
//
// What a view does differently is what web/page-policy.json says of it,
// read here (`reachesHomeserver`), never a test of the view's name in a
// suite: a suite asserts the same of every view.

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { diracServer, signInToServer } from './diracServer.mjs';
import { elementId, eventually, webdriver } from './webdriver.mjs';

const { hostPolicy } = await import(new URL('../../pagePolicy.mjs', import.meta.url).href);

const PATIENCE = { timeout: 60_000 };

export const VIEWS = ['web', 'server', 'desktopTab'];

/** The view this run is for. */
export const viewOfRun = () => {
  const view = process.env.DIRAC_VIEW ?? 'server';
  if (!VIEWS.includes(view)) throw new Error(`DIRAC_VIEW is one of ${VIEWS.join(', ')}`);
  return view;
};

/** What a run of `view` needs that is not set, if anything. */
export const missingFor = (view) => {
  const needs = {
    web: [],
    server: ['DIRAC_SERVER_BIN'],
    desktopTab: ['DIRAC_APP', 'DIRAC_TEST_OPENED_URLS', 'PW_WS'],
  }[view];
  return needs.filter((name) => !process.env[name]);
};

/**
 * Whether a page of `view` may contact the homeserver itself: not on a page
 * that connects to its own server alone (`connect-src` of the host's own
 * policy, page-policy.json's `noHomeserver`).
 */
export const reachesHomeserver = (view) => !hostPolicy(view, 'app', undefined).has('connect-src');

/** Signs the desktop app's window in, with webdriver `session`. */
const signInWindow = async (session, homeserver, account) => {
  const js = (script, ...args) => session.execute(script, ...args);
  await eventually(
    () => js(`return !!document.querySelector('input[name="usernameInput"]') || null`),
    { ...PATIENCE, what: 'the login page' }
  );
  await js('location.hash = arguments[0]', `#/login/${encodeURIComponent(homeserver)}/`);
  await eventually(
    () =>
      js(
        `const user = document.querySelector('input[name="usernameInput"]');
         return !!user && !user.disabled && !user.closest('fieldset:disabled, [inert]') &&
           Array.from(document.querySelectorAll('input')).some((i) => i.value === arguments[0]) &&
           !document.body.innerText.includes('Looking for homeserver') && !document.querySelector('[aria-label="Looking for homeserver"]') || null`,
        homeserver
      ),
    { ...PATIENCE, what: "the homeserver's login form" }
  );
  const [user] = await session.find('input[name="usernameInput"]');
  await session.type(user, account.user);
  const [password] = await session.find('input[name="passwordInput"]');
  await session.type(password, account.password);
  const [submit] = await session.find('button[type="submit"]');
  await session.click(submit);
  await eventually(() => js('return document.documentElement.dataset.account || null'), {
    ...PATIENCE,
    what: 'the window signed in',
  });
};

/** Opens a browser tab from the window's Settings, Desktop: its address. */
const openFromWindow = async (session, opened) => {
  const js = (script, ...args) => session.execute(script, ...args);
  const urls = () =>
    existsSync(opened) ? readFileSync(opened, 'utf8').trim().split('\n').filter(Boolean) : [];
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
  const [tab] = await eventually(async () => {
    const found = await session.find('[data-testid="account-tab"]');
    return found.length > 0 ? found : undefined;
  }, PATIENCE);
  await session.click(tab);
  await clickText('button', 'Desktop');
  const before = urls().length;
  await clickText('button', 'Open in Browser');
  const address = await eventually(() => urls()[before], {
    ...PATIENCE,
    what: 'the opening address',
  });
  await js(
    `(document.activeElement ?? document.body).dispatchEvent(
       new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))`
  );
  return address;
};

/**
 * @param {string} view
 * @param {{ homeserver: string, account: any, proxy?: any, browserArgs?: string[], viewport?: { width: number, height: number } }} options
 *
 * Opens `view` signed in to `account` on `homeserver` (an address the page
 * signs in with), in a browser behind `proxy` (a trafficRecorder) if one is
 * given. Answers the page, the view's own address (`base`, where its pages
 * and anything it fetches for them come from) and `close`; `tail` is what a
 * server wrote, for a failure's report.
 */
export const openView = async (
  view,
  { homeserver, account, proxy, browserArgs = [], viewport = { width: 1280, height: 1000 } }
) => {
  /** @type {(() => Promise<unknown> | unknown)[]} */
  const cleanups = [];
  const close = () =>
    cleanups
      .reverse()
      .reduce(
        (/** @type {Promise<unknown>} */ done, cleanup) =>
          done.then(() => Promise.resolve().then(cleanup)).catch(() => undefined),
        Promise.resolve()
      );
  const web = resolve(process.env.DIRAC_SERVER_WEB ?? 'dist');
  let tail = () => '';
  try {
    if (view === 'desktopTab') {
      const wd = webdriver(process.env.WEBDRIVER_URL ?? 'http://127.0.0.1:4444');
      const session = await wd.session({
        browserName: 'wry',
        'tauri:options': { application: process.env.DIRAC_APP },
      });
      cleanups.push(() => session.end());
      await signInWindow(session, homeserver, account);
      const address = await openFromWindow(session, process.env.DIRAC_TEST_OPENED_URLS);
      const browser = await chromium.connect(process.env.PW_WS);
      cleanups.push(() => browser.close());
      // The tab's own address is the app's, on loopback, never the proxy's.
      const context = await browser.newContext({
        viewport,
        ignoreHTTPSErrors: true,
        ...(proxy ? { proxy: { server: proxy.proxy, bypass: '*.localhost' } } : {}),
      });
      const page = await context.newPage();
      await page.goto(address);
      await page.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
      return { view, page, context, base: new URL(page.url()).origin, close, tail };
    }
    const browser = await chromium.launch({
      headless: true,
      args: [...(proxy?.browserArgs ?? []), ...browserArgs],
    });
    cleanups.push(() => browser.close());
    const context = await browser.newContext({ viewport, ignoreHTTPSErrors: true });
    const page = await context.newPage();
    let base;
    if (view === 'server') {
      const server = await diracServer({
        binary: process.env.DIRAC_SERVER_BIN,
        web,
        port: Number(process.env.SERVER_TEST_PORT ?? 8099),
        env: { DIRAC_SERVER_CALLS: 'off' },
      });
      cleanups.unshift(() => server.remove());
      await server.start();
      tail = () => server.tail();
      base = server.base;
      await signInToServer(page, base);
    } else if (process.env.BACKEND_TEST_URL) {
      base = process.env.BACKEND_TEST_URL;
    } else {
      // It reads the repository's scripts, which a run on a dev server lacks.
      const { serveDist } = await import('./dist-server.mjs');
      const port = Number(process.env.DIRAC_WEB_PORT ?? 8496);
      const stop = await serveDist(web, port);
      cleanups.unshift(() => stop?.());
      base = `http://127.0.0.1:${port}`;
    }
    await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
    // The form takes input once the homeserver shown is found.
    await page
      .waitForFunction(
        (server) => {
          const user = document.querySelector('input[name="usernameInput"]');
          return (
            !!user &&
            !user.closest('fieldset:disabled, [inert]') &&
            Array.from(document.querySelectorAll('input')).some((i) => i.value === server) &&
            !document.body.innerText.includes('Looking for homeserver') &&
            !document.querySelector('[aria-label="Looking for homeserver"]')
          );
        },
        homeserver,
        PATIENCE
      )
      .catch(async (error) => {
        const inputs = await page.evaluate(() =>
          Array.from(document.querySelectorAll('input')).map((i) => `${i.name}=${i.value}`)
        );
        console.error(
          `at ${page.url()}, inputs ${inputs.join(' ')}:\n${(await page.innerText('body')).slice(
            0,
            600
          )}`
        );
        throw error;
      });
    await page.locator('input[name="usernameInput"]').fill(account.user, PATIENCE);
    await page.locator('input[name="passwordInput"]').fill(account.password);
    await page.getByRole('button', { name: 'Login', exact: true }).click();
    await page
      .waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE)
      .catch(async (error) => {
        const shots = process.env.PREVIEW_VIDEOS_SCREENSHOTS;
        if (shots) await page.screenshot({ path: `${shots}/sign-in-failed.png` });
        console.error(`at ${page.url()}: ${(await page.innerText('body')).slice(0, 600)}`);
        throw error;
      });
    return { view, page, context, base, close, tail };
  } catch (error) {
    await close();
    throw error;
  }
};

/**
 * Collects, from every frame of `context`'s pages, what a page's policy
 * refused (`securitypolicyviolation`) and the console's errors. Call before
 * the page loads what is watched.
 */
export const watchPage = async (context, page) => {
  /** @type {string[]} */
  const refused = [];
  /** @type {string[]} */
  const errors = [];
  await context.exposeBinding('__diracRefused', ({ frame }, what) => {
    refused.push(`${frame?.url() ?? '?'}: ${what}`);
  });
  const listen = () => {
    document.addEventListener('securitypolicyviolation', (event) => {
      // @ts-ignore: the binding the suite exposed
      globalThis.__diracRefused?.(
        `${event.violatedDirective} refused ${event.blockedURI || '(inline)'}`
      );
    });
  };
  // Documents loaded from now on, and those already open.
  await context.addInitScript(listen);
  await Promise.all(page.frames().map((frame) => frame.evaluate(listen).catch(() => undefined)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
    if (/Content Security Policy|Refused to (frame|load|connect)/i.test(message.text())) {
      refused.push(message.text());
    }
  });
  page.on('pageerror', (error) => errors.push(`uncaught: ${error.message}`));
  return { refused, errors };
};
