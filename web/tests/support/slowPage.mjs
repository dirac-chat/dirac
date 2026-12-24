// Pages on a processor that is slower than the machine's, in Chromium: what
// happens in another order there is a fault that a quick machine hides.
// `suiteRunner.mjs` has a suite load this first (`--import`), with how many
// times slower in `HARNESS_SLOWER`. Workers and the suite itself keep their speed.

import { chromium } from 'playwright-core';

/** Has every page that `engine` opens run `rate` times slower, from before it loads anything. */
export const slowPages = (engine, rate) => {
  const slowed = new WeakMap();
  const slow = (page) => {
    if (!slowed.has(page)) {
      slowed.set(
        page,
        page
          .context()
          .newCDPSession(page)
          .then((session) => session.send('Emulation.setCPUThrottlingRate', { rate }))
      );
    }
    return slowed.get(page);
  };
  const slowContext = (context) => {
    // One that the page itself opened may be gone again by now.
    context.on('page', (page) => slow(page).catch(() => undefined));
    const newPage = context.newPage.bind(context);
    context.newPage = async (...args) => {
      const page = await newPage(...args);
      await slow(page);
      return page;
    };
    return context;
  };
  const slowBrowser = (browser) => {
    // `browser.newPage` makes its context with this as well.
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...args) => slowContext(await newContext(...args));
    return browser;
  };
  ['launch', 'connect'].forEach((name) => {
    const open = engine[name].bind(engine);
    engine[name] = async (...args) => slowBrowser(await open(...args));
  });
  const persistent = engine.launchPersistentContext.bind(engine);
  engine.launchPersistentContext = async (...args) => {
    const context = slowContext(await persistent(...args));
    await Promise.all(context.pages().map(slow));
    return context;
  };
};

if (process.env.HARNESS_SLOWER) slowPages(chromium, Number(process.env.HARNESS_SLOWER));
