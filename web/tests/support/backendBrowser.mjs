import './ownHosts.mjs';
import { chromium, firefox, webkit } from 'playwright-core';

/**
 * @param {string} browserName
 * @param {{ everyFrame?: boolean }} [options] `everyFrame` for a suite that
 * looks at each frame: without a graphics card WebKit draws none for up to two
 * seconds as it shows its first soft shadow, on a bare page as well. Painted by
 * the processor they all come.
 */
export const launchBackendBrowser = async (browserName, { everyFrame = false } = {}) => {
  if (browserName === 'webkit') {
    // Ephemeral WebKit contexts refuse access to the private file system.
    // Give each device its own temporary profile with working storage.
    /** @type {Set<import('playwright-core').BrowserContext>} */
    const contexts = new Set();
    return {
      /** @param {import('playwright-core').BrowserContextOptions} [options] */
      async newContext(options) {
        const context = await webkit.launchPersistentContext('', {
          ...options,
          headless: true,
          ...(everyFrame && { env: { ...process.env, WEBKIT_SKIA_ENABLE_CPU_RENDERING: '1' } }),
        });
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
