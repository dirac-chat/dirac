import { chromium, firefox, webkit } from 'playwright-core';

const engines = { chromium, firefox, webkit };

/**
 * Whether a browser is one of Chromium. Only there does Playwright give a test
 * the browser's own protocol: a finger that scrolls, an input method, a slower
 * processor, another screen, the frames that were drawn.
 */
export const isChromium = (browser) => browser?.browserType().name() === 'chromium';

/**
 * WebKit reports as an error of the page that a change of size is told in the
 * next frame. Nothing is lost by it and it comes and goes with the load of the
 * machine, so a suite there does not hear of it.
 */
const withoutResizeNotices = (browser) => {
  if (browser.browserType().name() !== 'webkit') return browser;
  for (const open of ['newContext', 'newPage']) {
    const plain = browser[open].bind(browser);
    browser[open] = async (...args) => {
      const opened = await plain(...args);
      await opened.addInitScript(() => {
        window.addEventListener('error', (event) => {
          if (event.message === 'ResizeObserver loop completed with undelivered notifications.')
            event.preventDefault();
        });
      });
      return opened;
    };
  }
  return browser;
};

/**
 * Connects to the shared Playwright BrowserServer launched by
 * `tests/harness-suites.mjs` when `HARNESS_BROWSER_WS` is set, or launches a
 * standalone browser when a suite is run directly.
 */
export async function openHarnessBrowser(browserName = 'msedge', options = {}) {
  const engine = engines[browserName] ?? chromium;
  const ws = process.env.HARNESS_BROWSER_WS;
  if (ws) return withoutResizeNotices(await engine.connect(ws));
  return withoutResizeNotices(
    await (engines[browserName]
      ? engine.launch({ headless: true, ...options })
      : chromium.launch({ channel: browserName, headless: true, ...options }))
  );
}
