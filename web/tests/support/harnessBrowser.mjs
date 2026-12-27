import './ownHosts.mjs';
import { chromium, firefox, webkit } from 'playwright-core';

const engines = { chromium, firefox, webkit };

/**
 * Whether a browser is one of Chromium. Only there does Playwright give a test
 * the browser's own protocol: a finger that scrolls, an input method, a slower
 * processor, another screen, the frames that were drawn.
 */
export const isChromium = (browser) => browser?.browserType().name() === 'chromium';

/**
 * What every page of a suite does without, whatever machine it runs on.
 *
 * WebKit reports as an error of the page that a change of size is told in the
 * next frame. Nothing is lost by it and it comes and goes with the load of the
 * machine. And a container without a network is offline to Chromium and
 * WebKit, though the pages come from the same machine.
 */
const settle = (name) => {
  if (name === 'webkit') {
    window.addEventListener('error', (event) => {
      if (event.message === 'ResizeObserver loop completed with undelivered notifications.')
        event.preventDefault();
    });
  }
  if (!navigator.onLine) {
    Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: () => true });
  }
};
const settled = (browser) => {
  for (const open of ['newContext', 'newPage']) {
    const plain = browser[open].bind(browser);
    browser[open] = async (...args) => {
      const opened = await plain(...args);
      await opened.addInitScript(settle, browser.browserType().name());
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
  if (ws) return settled(await engine.connect(ws));
  return settled(
    await (engines[browserName]
      ? engine.launch({ headless: true, ...options })
      : chromium.launch({ channel: browserName, headless: true, ...options }))
  );
}

/**
 * A profile on the disk that outlives its window, in the same browser: an
 * installed one, as on GitHub's machines, is found by its channel.
 */
export const openProfile = (browser, profile, options, browserName) =>
  browser.browserType().launchPersistentContext(profile, {
    ...(isChromium(browser) && browserName && !engines[browserName]
      ? { channel: browserName }
      : {}),
    ...options,
  });
