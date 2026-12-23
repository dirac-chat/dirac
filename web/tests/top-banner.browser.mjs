// The banners across the top of the app ("Connection Lost!", or that the
// homeserver is not answering normally) where the system's status bar lies
// over the window, and when they come and go. The harness
// (`top-banner.harness.tsx`) plays the backend.
//
// Needs no homeserver. `TOP_BANNER_SHOTS` names a folder for screenshots.

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const base = process.env.TOP_BANNER_TEST_URL ?? 'http://127.0.0.1:8099';
const browserName = process.env.TOP_BANNER_TEST_BROWSER ?? 'msedge';
const browser = await openHarnessBrowser(browserName);
const shots = process.env.TOP_BANNER_SHOTS;
const PATIENCE = { timeout: 15_000 };
const ANDROID_PHONE =
  'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';

const NONE = { top: 0, right: 0, bottom: 0, left: 0 };
const UPRIGHT = { top: 44, right: 0, bottom: 24, left: 0 };
const ON_ITS_SIDE = { top: 24, right: 0, bottom: 20, left: 42 };
const SCREENS = [
  { name: 'phone app', screen: 'phone', insets: UPRIGHT, android: true },
  { name: 'phone browser', screen: 'phone', insets: UPRIGHT, android: false },
  { name: 'phone app on its side', screen: 'wide', insets: ON_ITS_SIDE, android: true },
  { name: 'tablet browser', screen: 'wide', insets: { ...NONE, top: 24 }, android: false },
  { name: 'computer', screen: 'wide', insets: NONE, android: false },
];
const VARIANTS = {
  offline: {
    text: 'Connection Lost! Reconnecting...',
    session: { sync: 'offline' },
  },
  // Said by a backend that has waited a minute.
  busy: {
    text: 'Your homeserver is not answering normally right now. Dirac keeps trying.',
    session: { sync: 'running', refused: true },
    atOnce: true,
  },
  unreachable: {
    text: "Can't connect: this device does not trust the homeserver's certificate.",
    session: {
      sync: 'offline',
      unreachable: {
        code: 'certificate',
        message: "this device does not trust the homeserver's certificate",
      },
    },
  },
  server: { text: 'Connection to the Dirac server lost! Reconnecting...' },
};

const errors = [];
const applyInsets = (page, { insets, android }) =>
  page.evaluate(
    ({ sides, app }) => {
      if (app) document.body.dataset.platform = 'android';
      else delete document.body.dataset.platform;
      for (const prefix of ['android-inset', 'safe-area']) {
        for (const side of ['top', 'right', 'bottom', 'left']) {
          document.documentElement.style.removeProperty(`--${prefix}-${side}`);
        }
      }
      Object.entries(sides).forEach(([side, size]) =>
        document.documentElement.style.setProperty(
          `--${app ? 'android-inset' : 'safe-area'}-${side}`,
          `${size}px`
        )
      );
    },
    { sides: insets, app: android }
  );

const open = async (spec, theme = 'dark', context = {}) => {
  const viewport =
    spec.screen === 'phone' ? { width: 390, height: 844 } : { width: 844, height: 390 };
  const page = await browser.newPage({ viewport, ...context });
  page.on('pageerror', (error) => errors.push(error.message));
  // Fake clock eliminates ~90 s of real SHOW_AFTER_MS (5 s) / HIDE_AFTER_MS (2 s) waits.
  await page.clock.install();
  await page.goto(`${base}/tests/top-banner.html?screen=${spec.screen}&theme=${theme}`);
  await page.waitForFunction(() => window.topBanner !== undefined);
  await applyInsets(page, spec);
  await page.getByTestId('room-header').waitFor(PATIENCE);
  return page;
};
const say = (page, session) => page.evaluate((value) => window.topBanner.session(value), session);
const box = async (locator) => {
  const found = await locator.boundingBox();
  assert.ok(found, 'it is drawn');
  return found;
};
const banner = (page) => page.locator('[data-top-banner]');

try {
  // Reuse one page per layout ('phone' and 'wide') and check light theme once
  // (themes only change colors, not geometry).
  const checkScreen = async (page, screen, theme, variants) => {
    await applyInsets(page, screen);
    const { insets } = screen;
    const { width } = page.viewportSize();
    const header = page.getByTestId('room-header');
    const end = page.getByTestId('room-end');
    const before = { header: await box(header), end: await box(end) };
    assert.equal(before.header.y, insets.top, `${screen.name}: the app begins at the inset`);

    for (const [name, variant] of variants) {
      const what = `${screen.name}, ${theme}, ${name}`;
      // From here on the page's clock goes only as far as the suite says.
      if (!variant.atOnce) {
        await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
      }
      if (variant.session) await say(page, variant.session);
      else await page.evaluate(() => window.topBanner.serverLost(true));
      if (!variant.atOnce) {
        await page.clock.runFor(3_500);
        assert.equal(await banner(page).count(), 0, `${what}: not shown for a short loss`);
        await page.clock.runFor(1_600);
        await page.clock.resume();
      }
      const text = page.getByText(variant.text, { exact: true });
      await text.waitFor(PATIENCE);
      const frame = await box(banner(page));
      assert.deepEqual([frame.x, frame.y, frame.width], [0, 0, width], `${what}: to the edges`);
      const words = await box(text);
      assert.ok(words.y >= insets.top, `${what}: the text is under the status bar (${words.y})`);
      assert.ok(words.x >= insets.left, `${what}: the text is clear of the cutout`);
      assert.ok(words.x + words.width <= width - insets.right, `${what}: and of the right`);
      const painted = await banner(page).evaluate((node) => {
        const at = document.elementsFromPoint(window.innerWidth - 3, 1);
        return at.some((one) => one === node.firstElementChild);
      });
      assert.ok(painted, `${what}: its color is behind the status bar`);
      const below = await box(header);
      assert.equal(below.y, frame.height, `${what}: the app begins right under the banner`);
      const taken = below.y - insets.top;
      assert.ok(taken <= words.height + 10, `${what}: ${taken}px for ${words.height}px of text`);
      assert.deepEqual(await box(end), before.end, `${what}: the page ends where it did`);

      if (shots) {
        await page.screenshot({
          path: `${shots}/${screen.name} ${theme} ${name}.png`.replaceAll(' ', '-'),
        });
      }
      if (name === 'offline') {
        await page.evaluate(() => window.topBanner.show('call'));
        const card = await box(page.getByTestId('call'));
        assert.equal(card.y, insets.top + 16, `${what}: a call's card is clear of the status bar`);
        await page.evaluate(() => window.topBanner.show('modal'));
        const title = await box(page.getByTestId('modal-title'));
        assert.ok(title.y >= insets.top, `${what}: a page over the app is clear of it`);
        await page.evaluate(() => window.topBanner.show(undefined));
      }
      if (variant.session) await say(page, {});
      else await page.evaluate(() => window.topBanner.serverLost(false));
      await page.clock.runFor(2_100);
      await banner(page).waitFor({ ...PATIENCE, state: 'detached' });
      assert.deepEqual(await box(header), before.header, `${what}: back where it was`);
    }
    assert.equal(await page.evaluate(() => window.topBanner.mounts), 1, 'mounted once');
  };

  for (const layout of ['phone', 'wide']) {
    const group = SCREENS.filter((s) => s.screen === layout);
    const page = await open(group[0], 'dark');
    for (const screen of group) {
      await checkScreen(page, screen, 'dark', Object.entries(VARIANTS));
      console.log(`${screen.name}: every banner clear of the status bar, the app right under it`);
    }
    await page.close();
  }
  {
    const page = await open(SCREENS[0], 'light');
    await checkScreen(page, SCREENS[0], 'light', [Object.entries(VARIANTS)[0]]);
    await page.close();
  }

  // Out of sight and back, with the system stopping the page in between: the
  // clock goes on, the page's timers do not.
  const away = async (page, ms) => {
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const now = await page.evaluate(() => Date.now());
    // A moment ahead: the page's clock has moved on since it was read.
    await page.clock.pauseAt(now + 1_000);
    await page.clock.fastForward(ms);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.clock.resume();
  };
  const phone = { userAgent: ANDROID_PHONE };
  {
    const page = await open(SCREENS[0], 'dark', phone);
    await say(page, { sync: 'running', refused: true });
    await banner(page).waitFor(PATIENCE);
    await away(page, 10_000);
    await page.clock.runFor(300);
    assert.equal(await banner(page).count(), 1, 'a short look at another app keeps the banner');
    await away(page, 3_600_000);
    assert.equal(await banner(page).count(), 0, 'what was true an hour ago is not shown');
    await page.clock.runFor(1_500);
    assert.equal(await banner(page).count(), 0, 'nor while the app connects');
    await say(page, {});
    await page.clock.runFor(6_000);
    assert.equal(await banner(page).count(), 0, 'nor after it did');

    await say(page, { sync: 'offline' });
    await page.clock.runFor(5_100);
    await banner(page).waitFor(PATIENCE);
    await away(page, 3_600_000);
    assert.equal(await banner(page).count(), 0);
    await page.clock.runFor(3_500);
    assert.equal(await banner(page).count(), 0, 'not shown before SHOW_AFTER_MS');
    await page.clock.runFor(2_000);
    await banner(page).waitFor(PATIENCE);
    // Told at once by a backend that has waited since the return.
    await say(page, {});
    await page.clock.runFor(2_100);
    await banner(page).waitFor({ ...PATIENCE, state: 'detached' });
    await say(page, { sync: 'running', refused: true });
    await banner(page).waitFor({ timeout: 2_000 });
    await page.close();
  }
  {
    const page = await open(SCREENS[4]);
    await say(page, { sync: 'running', refused: true });
    await banner(page).waitFor(PATIENCE);
    await away(page, 3_600_000);
    await page.clock.runFor(300);
    assert.equal(await banner(page).count(), 1, 'a computer goes on syncing out of sight');
    await page.close();
  }
  {
    // Refusals that turn into a lost connection: one banner, whose words
    // change, never a moment without one.
    const page = await open(SCREENS[4]);
    await say(page, VARIANTS.busy.session);
    await page.getByText(VARIANTS.busy.text, { exact: true }).waitFor(PATIENCE);
    await page.evaluate(() => {
      let gaps = 0;
      Reflect.set(window, 'bannerGaps', () => gaps);
      new MutationObserver(() => {
        if (!document.querySelector('[data-top-banner]')) gaps += 1;
      }).observe(document.body, { subtree: true, childList: true });
    });
    await say(page, VARIANTS.offline.session);
    await page.getByText(VARIANTS.offline.text, { exact: true }).waitFor(PATIENCE);
    await say(page, VARIANTS.busy.session);
    await page.getByText(VARIANTS.busy.text, { exact: true }).waitFor(PATIENCE);
    assert.equal(
      await page.evaluate(() => Reflect.get(window, 'bannerGaps')()),
      0,
      'never without a banner'
    );
    await page.close();
    console.log('from refusals to a lost connection and back: one banner throughout');
  }
  console.log('back after a while: no banner for what was, one for what still is');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
