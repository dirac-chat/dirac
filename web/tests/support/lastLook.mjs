// Pictures of what a suite had on screen, for whoever reads of its failure
// elsewhere: with `HARNESS_PICTURES` a page is drawn into that folder before
// it is closed, and those still open when the suite breaks off or is stopped.

import path from 'node:path';

/** Has `browser` leave a picture in `folder` of every page that goes. */
export const lastLooks = (browser, folder) => {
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
  const lookAtAll = () =>
    Promise.all(browser.contexts().flatMap((context) => context.pages().map(look)));

  /** Has `target` show `pages()` before it closes. */
  const before = (target, pages) => {
    const close = target.close.bind(target);
    target.close = async (...args) => {
      await Promise.all(pages().map(look));
      return close(...args);
    };
  };
  const watched = new WeakSet();
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const context = await newContext(...args);
    if (!watched.has(context)) {
      watched.add(context);
      context.on('page', (page) => before(page, () => [page]));
      before(context, () => context.pages());
    }
    return context;
  };
  before(browser, () => browser.contexts().flatMap((context) => context.pages()));

  let ending = false;
  const end = async (code) => {
    if (ending) return;
    ending = true;
    await lookAtAll();
    process.exit(code);
  };
  process.on('uncaughtException', (error) => {
    console.error(error);
    end(1);
  });
  process.on('SIGTERM', () => end(143));
  return browser;
};
