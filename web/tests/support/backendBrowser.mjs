import './ownHosts.mjs';
import { chromium, firefox, webkit } from 'playwright-core';

/** @param {string} browserName */
export const launchBackendBrowser = async (browserName) => {
  if (browserName === 'webkit') {
    // Ephemeral WebKit contexts refuse access to the private file system.
    // Give each device its own temporary profile with working storage.
    /** @type {Set<import('playwright-core').BrowserContext>} */
    const contexts = new Set();
    return {
      /** @param {import('playwright-core').BrowserContextOptions} [options] */
      async newContext(options) {
        const context = await webkit.launchPersistentContext('', { ...options, headless: true });
        contexts.add(context);
        context.once('close', () => contexts.delete(context));
        return context;
      },
      async close() {
        await Promise.all([...contexts].map((context) => context.close()));
      },
    };
  }
  if (browserName === 'firefox') return firefox.launch({ headless: true });
  const channel = browserName === 'chromium' ? undefined : browserName;
  return chromium.launch({ channel, headless: true });
};
