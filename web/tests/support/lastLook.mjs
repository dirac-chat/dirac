// Pictures of what a suite had on screen, for whoever reads of its failure
// elsewhere. `suiteRunner.mjs` has a suite load this first (`--import`), with
// the folder for them in `HARNESS_PICTURES`: what is still open is drawn when
// the suite closes its browser, breaks off or is stopped, and in a harness
// suite every page before it closes. A live suite may be about what a page
// that closes at once leaves behind: there a page is not held up for it.

import path from 'node:path';
import { chromium, firefox, webkit } from 'playwright-core';

/** Has the browsers that `engines` open leave their pictures in `folder`. */
export const lastLooks = (engines, folder, { everyPage = false } = {}) => {
  const seen = new WeakSet();
  let count = 0;
  const look = async (page) => {
    if (seen.has(page) || page.isClosed()) return;
    seen.add(page);
    count += 1;
    const file = path.join(folder, `${String(count).padStart(3, '0')}.jpg`);
    await page
      .screenshot({ path: file, type: 'jpeg', quality: 60, timeout: 3000 })
      .catch(() => undefined);
  };

  /** Has the pages of `target` drawn before it closes. */
  const before = (target, pages) => {
    const close = target.close.bind(target);
    target.close = async (...args) => {
      await Promise.all(pages().map(look));
      return close(...args);
    };
  };
  /** What gives the pages of each browser that was opened. */
  const opened = [];
  const watchContext = (context) => {
    context.on('page', (page) => before(page, () => [page]));
    before(context, () => context.pages());
  };
  const watchBrowser = (browser) => {
    const pages = () => browser.contexts().flatMap((context) => context.pages());
    opened.push(pages);
    before(browser, pages);
    if (!everyPage) return browser;
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...args) => {
      const context = await newContext(...args);
      watchContext(context);
      return context;
    };
    return browser;
  };

  engines.forEach((engine) => {
    ['launch', 'connect'].forEach((name) => {
      const open = engine[name].bind(engine);
      engine[name] = async (...args) => watchBrowser(await open(...args));
    });
    const persistent = engine.launchPersistentContext.bind(engine);
    engine.launchPersistentContext = async (...args) => {
      const context = await persistent(...args);
      opened.push(() => context.pages());
      return context;
    };
  });

  let ending = false;
  const end = async (code) => {
    if (ending) return;
    ending = true;
    await Promise.all(opened.flatMap((pages) => pages().map(look)));
    process.exit(code);
  };
  process.on('uncaughtException', (error) => {
    console.error(error);
    end(1);
  });
  process.on('SIGTERM', () => end(143));
};

if (process.env.HARNESS_PICTURES) {
  lastLooks([chromium, firefox, webkit], process.env.HARNESS_PICTURES, {
    everyPage: !!process.env.HARNESS_BROWSER_WS,
  });
}
