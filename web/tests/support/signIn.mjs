// What the suites of signing in share: the whole app at its own address on
// homeservers that the page plays (`sign-in.html`), the pages a sign-in
// provider shows, and the ways a person goes through the forms. Things are
// named by what is seen or read out.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isChromium, openHarnessBrowser } from './harnessBrowser.mjs';
import { eventually } from './mainView.mjs';

export { eventually };

export const PASSWORD = 'correct horse';
/** The page that the tab showed before the app. */
export const BEFORE = 'https://before.example/';
export const ROBIN = '@robin:example.org';
export const WREN = '@wren:example.org';

const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PHONE = {
  viewport: { width: 390, height: 780 },
  hasTouch: true,
  isMobile: true,
  userAgent:
    'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
};

/** An error as a homeserver gives it, for `refuse`. */
export const refusal = (errcode, status, message, more = {}) => ({
  code: 'matrix',
  message,
  matrix: { errcode, status, ...more },
});

/**
 * The page of a sign-in provider: whoever signs on there is sent back with a
 * token, or goes back by a link without one.
 */
const providerPage = (back) => {
  const link = (name, token) => {
    const url = new URL(back);
    if (token) url.searchParams.set('loginToken', token);
    return `<p><a href="${url.toString().replaceAll('&', '&amp;')}">${name}</a></p>`;
  };
  return `<!DOCTYPE html><title>Provider</title><h1>Provider</h1>
${link('Continue as Robin', 'token-robin')}
${link('Continue as Wren', 'token-wren')}
${link('Continue as Gone', 'token-gone')}
${link('Continue as nobody', 'token-nobody')}
${link('Continue as untrusted', 'token-untrusted')}
${link('Continue as unencrypted', 'token-unencrypted')}`;
};

/** Everything a check does with one browser that has the app open. */
export class SignInView {
  constructor(base, context, page) {
    this.base = base;
    this.context = context;
    this.page = page;
    this.errors = [];
    page.on('pageerror', (error) => this.errors.push(error.message));
    /** Menus, dialogs, tooltips: what is laid over the page. */
    this.over = page.locator('#portalContainer');
    this.server = page.getByLabel('Homeserver', { exact: true });
    this.username = page.getByLabel('Username', { exact: true });
    this.email = page.getByLabel('Email', { exact: true });
    this.password = page.getByLabel('Password', { exact: true });
    this.confirm = page.getByLabel('Confirm Password', { exact: true });
  }

  button(name, options = {}) {
    return this.page.getByRole('button', { name, exact: true, ...options });
  }

  link(name) {
    return this.page.getByRole('link', { name, exact: true });
  }

  text(text) {
    return this.page.getByText(text, { exact: true });
  }

  /** Opens the app at a path of its own, `/login/example.org` for example. */
  async open(at) {
    await this.page.goto(`${this.base}/#${at}`);
  }

  /** Changes the homeservers: `play('hold', 'auth.discover')`. */
  async play(method, ...args) {
    // The app loads after the page has.
    await this.page.waitForFunction(() => window.signIn);
    return this.page.evaluate(({ name, given }) => window.signIn[name](...given), {
      name: method,
      given: args,
    });
  }

  /** What the page asked the backend by a command, in order. */
  async asked(method) {
    return (await this.play('asked', method)).map(({ params }) => params);
  }

  /** The app's own path, without what stands before it. */
  async at() {
    return decodeURIComponent(await this.page.evaluate(() => window.location.hash.slice(1)));
  }

  /** What an error says, or that there is none. */
  alerts() {
    return this.page.evaluate(() =>
      Array.from(document.querySelectorAll('[role="alert"]'), (one) => one.innerText.trim()).filter(
        Boolean
      )
    );
  }

  /** The name of what has the focus, or its tag where it has none. */
  focused() {
    return this.page.evaluate(() => {
      const { activeElement: active } = document;
      if (!active || active === document.body) return 'nothing';
      return (
        (active instanceof HTMLInputElement ? active.labels?.[0]?.innerText : undefined) ??
        active.ariaLabel ??
        document.getElementById(active.getAttribute('aria-labelledby') ?? '')?.innerText ??
        (active.innerText.trim().slice(0, 60) || active.tagName)
      );
    });
  }

  async logIn(user = 'robin', password = PASSWORD) {
    await this.username.fill(user);
    await this.password.fill(password);
    await this.button('Sign In').click();
  }

  /** The client is open, at Home by default. */
  async inside(what = 'Harbor Plans') {
    await this.page.getByRole('link', { name: what }).first().waitFor();
  }

  /** Nothing went wrong unseen: no page error, nothing the mock did not answer. */
  async finish() {
    assert.deepEqual(this.errors, [], 'page errors');
    if (!this.page.url().startsWith(this.base)) return;
    assert.deepEqual(await this.page.evaluate(() => window.mockBackend.unhandled()), []);
  }
}

const file = (name) => new URL(`../../public/${name}`, import.meta.url);

/**
 * Runs a suite's checks one after another, each in a new browser, as
 * `mainViewSuite` does. Its options are where the app opens (`at`), what the
 * homeservers are like (`start`), and how the browser is (`phone`, `screen`,
 * `before`: a function run in the page before the app).
 */
export async function signInSuite(define) {
  const base = process.env.SIGN_IN_TEST_URL ?? 'http://127.0.0.1:8099';
  const only = process.env.SIGN_IN_ONLY;
  const screenshot = process.env.SIGN_IN_SCREENSHOT;
  const browser = await openHarnessBrowser(process.env.SIGN_IN_TEST_BROWSER ?? 'msedge');
  const checks = [];
  define((name, options, run) => checks.push({ name, options, run }));
  const failed = [];
  try {
    for (const { name, options, run } of checks) {
      if (only && !name.includes(only)) continue;
      if (options.chromium && !isChromium(browser)) {
        console.log(`SKIP ${name}: it needs ${options.chromium}`);
        continue;
      }
      const { at = '/login/example.org', phone = false, start = {}, screen = {}, before } = options;
      const context = await browser.newContext({
        ...(phone ? PHONE : DESKTOP),
        ...(phone && !isChromium(browser) ? { isMobile: undefined } : {}),
        locale: 'en-US',
        timezoneId: 'UTC',
        ...screen,
      });
      context.setDefaultTimeout(15_000);
      context.setDefaultNavigationTimeout(40_000);
      await context.addInitScript((given) => {
        window.signInStart = given;
      }, start);
      if (before) await context.addInitScript(before);
      // The app at its own address, where a homeserver sends the browser back.
      const harness = await (await fetch(`${base}/tests/sign-in.html`)).text();
      const app = harness.replace('./sign-in.harness', '/tests/sign-in.harness');
      await context.route(
        (url) => url.origin === base && url.pathname === '/',
        (route) => route.fulfill({ contentType: 'text/html', body: app })
      );
      await context.route(`${base}/sso-return.*`, async (route) => {
        const { pathname } = new URL(route.request().url());
        await route.fulfill({
          contentType: pathname.endsWith('.js') ? 'text/javascript' : 'text/html',
          body: await readFile(file(pathname.slice(1)), 'utf8'),
        });
      });
      await context.route('https://id.example.org/**', (route) => {
        const back = new URL(route.request().url()).searchParams.get('redirectUrl');
        return route.fulfill({ contentType: 'text/html', body: providerPage(back) });
      });
      await context.route('https://matrix.example.org/**', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<title>Homeserver</title>Your step' })
      );
      await context.route(BEFORE, (route) =>
        route.fulfill({ contentType: 'text/html', body: '<title>Before</title>' })
      );
      const page = await context.newPage();
      const view = new SignInView(base, context, page);
      const started = Date.now();
      try {
        await page.goto(BEFORE);
        await view.open(at);
        await run(view);
        await view.finish();
      } catch (error) {
        failed.push(name);
        console.error(`FAIL ${name}`, error);
        if (screenshot) await page.screenshot({ path: screenshot });
      }
      await context.close();
      if (failed.at(-1) !== name) console.log(`PASS ${name} (${Date.now() - started} ms)`);
    }
  } finally {
    await browser.close();
  }
  if (failed.length > 0) throw new Error(`Failed: ${failed.join('; ')}`);
}
