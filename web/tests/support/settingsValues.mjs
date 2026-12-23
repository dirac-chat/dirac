// Opens `settings-values.html` for the suites that check what the settings
// store and send, and reads the two records they check: the device's storage
// and the commands the backend got.
import assert from 'node:assert/strict';

/**
 * Opens the page in a browser context of its own, or in `context` as another
 * tab of it. `stored` is what the device has kept from before, by storage
 * key: text as it is, anything else as JSON. `prepare` gets the context
 * before the page loads.
 *
 * @param {import('playwright-core').Browser} browser
 * @param {string} origin
 * @param {{
 *   view?: string,
 *   page?: string,
 *   account?: string,
 *   mobile?: boolean,
 *   host?: string,
 *   setup?: object,
 *   stored?: Record<string, unknown>,
 *   context?: import('playwright-core').BrowserContext,
 *   contextOptions?: import('playwright-core').BrowserContextOptions,
 *   prepare?: (context: import('playwright-core').BrowserContext) => Promise<unknown>,
 *   query?: Record<string, string>,
 * }} [options]
 */
export const openValues = async (
  browser,
  origin,
  {
    view = 'settings',
    page: settingsPage,
    account,
    mobile = false,
    host,
    setup,
    stored,
    context: shared,
    contextOptions,
    prepare,
    query = {},
  } = {}
) => {
  const context =
    shared ??
    (await browser.newContext({
      ...(mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {}),
      ...contextOptions,
    }));
  // The homeserver of the page's account: its pictures are not looked at.
  await context.route('https://matrix.example.org/**', (route) => route.fulfill({ status: 404 }));
  await prepare?.(context);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  if (stored) {
    const items = Object.entries(stored).map(([key, value]) => [
      key,
      typeof value === 'string' ? value : JSON.stringify(value),
    ]);
    // Once: a reload finds what the page itself stored since.
    await page.addInitScript((given) => {
      if (sessionStorage.getItem('stored-before')) return;
      sessionStorage.setItem('stored-before', 'yes');
      given.forEach(([key, value]) => localStorage.setItem(key, value));
    }, items);
  }
  const params = new URLSearchParams({ view, ...query });
  if (settingsPage) params.set('page', settingsPage);
  if (account) params.set('account', account);
  if (mobile) params.set('mobile', '');
  if (host) params.set('host', host);
  if (setup) params.set('with', JSON.stringify(setup));
  await page.goto(`${origin}/tests/settings-values.html?${params}`);
  await page.waitForFunction(() => window.mockBackend !== undefined);
  return {
    context,
    page,
    /** Checks that nothing went wrong unseen, and closes the page. */
    done: async () => {
      assert.deepEqual(errors, [], 'errors on the page');
      assert.deepEqual(
        await page.evaluate(() => window.mockBackend.unhandled()),
        [],
        'asked of the backend and not played'
      );
      if (shared) await page.close();
      else await context.close();
    },
  };
};

/** A storage item, parsed; null when there is none. */
export const storedItem = (page, key) =>
  page.evaluate((name) => JSON.parse(localStorage.getItem(name) ?? 'null'), key);

/** The settings as stored; null while nothing was changed. */
export const storedSettings = (page) => storedItem(page, 'settings');

/** Waits until a read gives what is expected, and shows what it gave otherwise. */
export const eventually = async (read, expected, message) => {
  const until = Date.now() + 5000;
  for (;;) {
    const got = await read();
    try {
      assert.deepEqual(got, expected, message);
      return;
    } catch (error) {
      if (Date.now() > until) throw error;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
};

/** The commands of the given kinds the backend got, in order, with what they carried. */
export const sent = async (page, ...methods) =>
  (await page.evaluate(() => window.mockBackend.calls()))
    .filter(({ method }) => methods.includes(method))
    .map(({ method, params }) => [method, params]);
