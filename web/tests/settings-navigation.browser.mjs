import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as paceTouch } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { fingerOn, inChromium } from './support/touch.mjs';
import { build } from 'vite';
import { compiledEmojiData } from '../emojiDataPlugin.mjs';
import { vanillaExtractPlugin } from '@vanilla-extract/vite-plugin';

// When run standalone (no pre-warmed Vite server URL), build and serve static
// assets through Playwright so a Vite reload cannot replace the document in the
// middle of a history traversal. Under harness-suites.mjs Vite pre-bundles all
// harness entries up front, and the guard in `openHarness` below still catches
// any unexpected reload.
const useLiveServer = Boolean(process.env.SETTINGS_NAV_TEST_URL);
let files = [];
if (!useLiveServer) {
  const web = fileURLToPath(new URL('../', import.meta.url));
  const built = await build({
    configFile: false,
    root: web,
    publicDir: false,
    logLevel: 'error',
    plugins: [compiledEmojiData(), vanillaExtractPlugin()],
    resolve: { dedupe: ['react', 'react-dom'] },
    build: {
      write: false,
      rolldownOptions: { input: path.join(web, 'tests/settings-navigation.html') },
    },
  });
  files = (Array.isArray(built) ? built : [built]).flatMap((bundle) =>
    'output' in bundle ? bundle.output : []
  );
  assert.ok(files.some((file) => file.fileName === 'tests/settings-navigation.html'));
}
const contentTypes = new Map([
  ['.html', 'text/html'],
  ['.css', 'text/css'],
  ['.js', 'text/javascript'],
]);
const browser = await openHarnessBrowser(process.env.SETTINGS_NAV_TEST_BROWSER ?? 'msedge');
const base = process.env.SETTINGS_NAV_TEST_URL ?? 'http://127.0.0.1:8086';
const errors = [];
/** @type {(error: Error) => void} */
let rejectReplacement;
const replacement = new Promise((_, reject) => {
  rejectReplacement = reject;
});
const openHarness = async (/** @type {import('playwright-core').Page} */ page) => {
  if (!useLiveServer) {
    await page.route(`${base}/**`, (route) => {
      const name = new URL(route.request().url()).pathname.slice(1);
      const file = files.find((entry) => entry.fileName === name);
      if (!file) return route.abort();
      const source = file.type === 'asset' ? file.source : file.code;
      return route.fulfill({
        contentType: contentTypes.get(path.extname(name)),
        body: typeof source === 'string' ? source : Buffer.from(source),
      });
    });
  }
  let expectedDocument = false;
  // Said once for each document: going back and forth within one makes none.
  await page.addInitScript(() => {
    if (window.parent === window && window.location.href !== 'about:blank')
      console.debug('settings harness: a document');
  });
  const isDocument = (message) => message.text() === 'settings harness: a document';
  page.on('console', (message) => {
    if (!isDocument(message)) return;
    if (expectedDocument) {
      expectedDocument = false;
      return;
    }
    rejectReplacement(new Error(`The settings harness document was replaced at ${page.url()}`));
  });
  return async (query = '') => {
    expectedDocument = true;
    const committed = page.waitForEvent('console', isDocument);
    await page.goto(`${base}/tests/settings-navigation.html${query}`);
    await committed;
  };
};
const run = async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const load = await openHarness(page);
  page.setDefaultTimeout(10000);
  page.on('pageerror', (error) => errors.push(error.message));
  const touch = await fingerOn(page);
  // What the page did, for a wait that runs out: a failure in CI that does
  // not happen elsewhere then says where the page stood.
  await page.addInitScript(() => {
    const events = [];
    const start = performance.now();
    const note = (what) => {
      const pageState = document.querySelector('[data-testid="page-state"]')?.textContent;
      events.push(
        `${Math.round(performance.now() - start)}ms ${what} ` +
          `depth=${window.history.state?.__diracModalHistoryDepth ?? 0} state=${pageState}`
      );
      if (events.length > 40) events.shift();
    };
    ['touchstart', 'touchend', 'touchcancel'].forEach((type) =>
      window.addEventListener(type, () => note(type), true)
    );
    window.addEventListener('popstate', () => note('popstate'));
    window.addEventListener('resize', () => note('resize'));
    const { pushState, back } = window.history;
    window.history.pushState = (...args) => {
      note('pushState');
      pushState.apply(window.history, args);
    };
    window.history.back = () => {
      note('back');
      back.apply(window.history);
    };
    /** @type {any} */ (window).settingsNavEvents = events;
  });
  const explain = (wait) =>
    wait.catch(async (error) => {
      const seen = await page
        .evaluate(() => {
          const el = document.querySelector('[data-testid="page"]');
          const layer = el?.parentElement?.parentElement;
          return {
            state: document.querySelector('[data-testid="page-state"]')?.textContent,
            depth: window.history.state?.__diracModalHistoryDepth ?? 0,
            left: el?.getBoundingClientRect().left,
            transform: layer?.style.transform,
            transition: layer?.style.transition,
            rootScrollLeft: layer?.parentElement?.scrollLeft,
            focused: document.activeElement?.outerHTML.slice(0, 80),
            events: /** @type {any} */ (window).settingsNavEvents,
          };
        })
        .catch((reason) => String(reason));
      console.error('The page when the wait ran out:', JSON.stringify(seen, null, 1));
      throw error;
    });
  const state = async (expected) =>
    explain(
      page.waitForFunction(
        (value) => document.querySelector('[data-testid="page-state"]')?.textContent === value,
        expected
      )
    );
  const depth = async (expected) =>
    explain(
      page.waitForFunction(
        (value) => (history.state?.__diracModalHistoryDepth ?? 0) === value,
        expected
      )
    );
  const position = async (expected) =>
    explain(
      page.waitForFunction((x) => {
        const el = document.querySelector('[data-testid="page"]');
        return el && Math.abs(el.getBoundingClientRect().left - x) < 1;
      }, expected)
    );
  /** @param {'touchEnd' | 'touchCancel'} [end] */
  async function swipe(x1, y1, x2, y2, duration = 250, end = 'touchEnd') {
    await touch('touchStart', [x1, y1]);
    for (let i = 1; i <= 5; i += 1) {
      await paceTouch(duration / 5);
      await touch('touchMove', [x1 + ((x2 - x1) * i) / 5, y1 + ((y2 - y1) * i) / 5]);
    }
    await touch(end);
  }
  await load();
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await state('menu');
  await depth(1);
  await swipe(290, 500, 70, 500);
  await state('menu');
  assert.equal(await page.getByTestId('page').count(), 0, 'fresh menu cannot reveal empty content');
  assert.equal((await page.getByTestId('menu').boundingBox()).width, 390);
  await page.getByRole('button', { name: 'General', exact: true }).click();
  await state('page');
  await depth(2);
  await position(0);
  const draft = page.getByRole('textbox', { name: 'Draft', exact: true });
  await draft.fill('unsaved draft');
  await draft.blur();
  await page.getByTestId('page').evaluate((el) => {
    el.scrollTop = 300;
  });
  await swipe(70, 500, 285, 500);
  await state('menu');
  await position(334);
  await depth(1);
  assert.equal(await page.getByTestId('page').evaluate((el) => el.scrollTop), 300);
  assert.equal(await page.getByTestId('main-nav-state').textContent(), 'closed');
  assert.equal(
    await page.getByTestId('page').evaluate((el) => el.closest('[inert]') !== null),
    true
  );
  await swipe(285, 500, 70, 500);
  await state('page');
  await position(0);
  await depth(2);
  assert.equal(await draft.inputValue(), 'unsaved draft');
  assert.equal(await page.getByTestId('page').evaluate((el) => el.scrollTop), 300);
  await swipe(70, 500, 110, 500, 400);
  await state('page');
  await position(0);
  await swipe(70, 500, 285, 500, 250, 'touchCancel');
  await state('page');
  await position(0);
  // Up and down belongs to the page, which only Chromium's finger scrolls.
  if (inChromium(page)) {
    await page.getByTestId('page').evaluate((el) => {
      el.addEventListener('scrollend', () => el.setAttribute('data-scroll-ended', ''), {
        once: true,
      });
    });
    await swipe(180, 600, 185, 320);
    assert.ok(
      await page.getByTestId('page').evaluate((el) => el.scrollTop > 300),
      'vertical scrolling works'
    );
    await page.locator('[data-testid="page"][data-scroll-ended]').waitFor();
    await page.getByTestId('page').evaluate((el) => {
      el.scrollTop = 0;
    });
  } else await swipe(180, 600, 185, 320);
  await state('page');
  for (const locator of [page.getByTestId('opt-out'), draft, page.getByRole('slider')]) {
    await locator.scrollIntoViewIfNeeded();
    const rect = await locator.boundingBox();
    await swipe(
      rect.x + 15,
      rect.y + rect.height / 2,
      Math.min(300, rect.x + 180),
      rect.y + rect.height / 2
    );
    await state('page');
    await position(0);
  }
  const horizontal = page.getByTestId('horizontal');
  await horizontal.evaluate((el) => {
    el.scrollLeft = 400;
  });
  const rect = await horizontal.boundingBox();
  await swipe(70, rect.y + 20, 250, rect.y + 20);
  await state('page');
  // Only Chromium's finger scrolls.
  if (inChromium(page)) {
    assert.ok(
      await horizontal.evaluate((el) => el.scrollLeft < 400),
      'horizontal scroller consumes gesture'
    );
  }
  await touch('touchStart', [70, 500]);
  await touch('touchMove', [180, 500]);
  await touch('touchStart', [180, 500], [230, 550]);
  await touch('touchEnd');
  await state('page');
  await position(0);
  await page.getByRole('button', { name: 'Open nested', exact: true }).click();
  await depth(3);
  // Dispatch inside the child to check listener isolation without Chromium's
  // native horizontal overscroll invoking browser Back on the child itself.
  await page.getByRole('textbox', { name: 'Nested field' }).evaluate((el) => {
    for (const [type, x] of /** @type {[string, number][]} */ ([
      ['touchstart', 70],
      ['touchmove', 285],
      ['touchend', 285],
    ])) {
      const touch = window.makeTouch({ target: el, x, y: 500 });
      el.dispatchEvent(
        new TouchEvent(type, {
          bubbles: true,
          cancelable: true,
          touches: window.touchList(type === 'touchend' ? [] : [touch]),
        })
      );
    }
  });
  await state('page');
  await page.evaluate(() => history.back());
  await page.getByRole('textbox', { name: 'Nested field' }).waitFor({ state: 'detached' });
  await depth(2);
  await page.evaluate(() => history.back());
  await state('menu');
  await position(334);
  await depth(1);
  await page.touchscreen.tap(365, 500);
  await state('page');
  await depth(2);
  await position(0);
  // The same 80 px fling, too short to toggle by distance, at 0.4 and then
  // 0.8 px/ms: only the faster one crosses the 0.5 px/ms that snaps the menu
  // open. The gesture reads its speed from `Date.now`, which the page's clock
  // stands still on while the test moves it, so the speed is exactly what the
  // test says however busy the machine is.
  const fling = (ms) =>
    page.evaluate(async (duration) => {
      const el = document.elementFromPoint(70, 500);
      if (!el) throw new Error('Nothing under the fling');
      const send = (type, x) => {
        const touch = window.makeTouch({ target: el, x, y: 500 });
        el.dispatchEvent(
          new TouchEvent(type, {
            bubbles: true,
            cancelable: true,
            touches: window.touchList(type === 'touchend' ? [] : [touch]),
            changedTouches: window.touchList([touch]),
          })
        );
      };
      const realNow = Date.now;
      let now = realNow();
      Date.now = () => now;
      try {
        send('touchstart', 70);
        for (let i = 1; i <= 5; i += 1) {
          now += duration / 5;
          send('touchmove', 70 + 16 * i);
        }
        send('touchend', 150);
      } finally {
        Date.now = realNow;
      }
      // Let the snap that the gesture started run to its end.
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await Promise.all(document.getAnimations().map((animation) => animation.finished));
    }, ms);
  await fling(200);
  await state('page');
  await position(0);
  await fling(100);
  await state('menu');
  await position(334);
  await page.setViewportSize({ width: 430, height: 844 });
  await position(374);
  await page.getByRole('button', { name: 'Return to settings page' }).focus();
  await page.keyboard.press('Enter');
  await state('page');
  await position(0);
  // Model a delayed WebView history traversal: reopening must wait until the
  // previous page entry is consumed, rather than pushing above a stale token.
  await page.evaluate(() => {
    const back = history.back.bind(history);
    history.back = () => {
      window.setTimeout(back, 80);
    };
  });
  for (let i = 0; i < 5; i += 1) {
    await page
      .getByRole('button', { name: 'Back to menu', exact: true })
      .evaluate((el) => el.click());
    await state('menu');
    await page.getByRole('button', { name: 'Account', exact: true }).evaluate((el) => el.click());
    await state('page');
    await depth(2);
    await position(0);
  }
  await page.evaluate(() => history.back());
  await state('menu');
  await depth(1);
  await page.evaluate(() => history.back());
  await page.getByTestId('page-state').waitFor({ state: 'detached' });
  await depth(0);
  await load('?direct=0');
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await state('page');
  await depth(2);
  await position(0);
  await page.evaluate(() => history.back());
  await state('menu');
  await depth(1);
  await page.evaluate(() => history.back());
  await page.getByTestId('page-state').waitFor({ state: 'detached' });
  // Landscape safe-area padding narrows the actual settings surface. The peek
  // must remain inside that surface, even though innerWidth includes the insets.
  await page.setViewportSize({ width: 740, height: 390 });
  await load('?direct=0');
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await depth(2);
  await page.locator('[data-mobile-fullscreen]').evaluate((el) => {
    el.style.paddingLeft = '44px';
    el.style.paddingRight = '44px';
  });
  await page.getByRole('button', { name: 'Back to menu', exact: true }).click();
  await state('menu');
  await position(640);
  const peek = page.getByRole('button', { name: 'Return to settings page' });
  assert.equal(await peek.evaluate((el) => document.elementFromPoint(670, 200) === el), true);
  await page.touchscreen.tap(670, 200);
  await state('page');
  await position(44);

  const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  desktop.on('pageerror', (error) => errors.push(error.message));
  const loadDesktop = await openHarness(desktop);
  await loadDesktop('?mobile=false');
  await desktop.getByRole('button', { name: 'Open settings', exact: true }).click();
  await desktop.getByTestId('page').waitFor();
  assert.equal(await desktop.getByRole('button', { name: 'Return to settings page' }).count(), 0);
  await desktop.getByRole('button', { name: 'Back to menu', exact: true }).click();
  await desktop.getByTestId('page').waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  console.log(
    'Settings swipes, retained input/scroll, gesture exclusions, history, nested surfaces, resize, and desktop checks passed.'
  );
};
try {
  await Promise.race([run(), replacement]);
} finally {
  await browser.close();
}
