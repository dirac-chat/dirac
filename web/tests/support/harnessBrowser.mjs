import { chromium, firefox, webkit } from 'playwright-core';

const engines = { chromium, firefox, webkit };

/**
 * Whether a browser is one of Chromium. Only there does Playwright give a test
 * the browser's own protocol: a finger that scrolls, an input method, a slower
 * processor, another screen, the frames that were drawn.
 */
export const isChromium = (browser) => browser?.browserType().name() === 'chromium';

/**
 * Connects to the shared Playwright BrowserServer launched by
 * `tests/harness-suites.mjs` when `HARNESS_BROWSER_WS` is set, or launches a
 * standalone browser when a suite is run directly.
 */
export async function openHarnessBrowser(browserName = 'msedge', options = {}) {
  const engine = engines[browserName] ?? chromium;
  const ws = process.env.HARNESS_BROWSER_WS;
  if (ws) return engine.connect(ws);
  return engines[browserName]
    ? engine.launch({ headless: true, ...options })
    : chromium.launch({ channel: browserName, headless: true, ...options });
}
