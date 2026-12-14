// The banners across the top of the app ("Connection Lost!") where the
// system's status bar lies over the window. The harness
// (`top-banner.harness.tsx`) plays the backend.
//
// - in the phone's layout and in the wide one (a phone on its side, with the
//   camera's cutout at the left), in both themes, with the insets of the
//   Android app, of a phone's browser, and none: each banner's color reaches
//   the window's top and both sides, its text is clear of the insets, and the
//   app begins right under it, down by no more than the banner's text takes;
// - the app under it is not mounted again as a banner comes and goes, and is
//   back where it was after;
// - the card of an incoming call and a page over the app stay clear of the
//   status bar while a banner shows;
// - a phone that comes back to the app after a while shows no banner for what
//   was true before, and shows one again when the connection stays down; a
//   computer, and a short look at another app, keep the banner.
//
// Needs no homeserver. `TOP_BANNER_SHOTS` names a folder for screenshots.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';

const base = process.env.TOP_BANNER_TEST_URL ?? 'http://127.0.0.1:8099';
const engines = { chromium, firefox, webkit };
const browserName = process.env.TOP_BANNER_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });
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
    session: { sync: 'offline', refused: true },
  },
  error: { text: 'Connection Lost!', session: { sync: 'error', refused: true } },
  unreachable: {
    text: "Can't connect: this device does not trust the homeserver's certificate.",
    session: {
      sync: 'offline',
      refused: true,
      unreachable: {
        code: 'certificate',
        message: "this device does not trust the homeserver's certificate",
      },
    },
  },
  server: { text: 'Connection to the Dirac server lost! Reconnecting...' },
};

const errors = [];
const open = async ({ screen, insets, android }, theme = 'dark', context = {}) => {
  const viewport = screen === 'phone' ? { width: 390, height: 844 } : { width: 844, height: 390 };
  const page = await browser.newPage({ viewport, ...context });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/top-banner.html?screen=${screen}&theme=${theme}`);
  await page.waitForFunction(() => window.topBanner !== undefined);
  await page.evaluate(
    ({ sides, app }) => {
      // As the app's activity says them, or as a browser's env() does.
      if (app) document.body.dataset.platform = 'android';
      Object.entries(sides).forEach(([side, size]) =>
        document.documentElement.style.setProperty(
          `--${app ? 'android-inset' : 'safe-area'}-${side}`,
          `${size}px`
        )
      );
    },
    { sides: insets, app: android }
  );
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
  for (const screen of SCREENS) {
    for (const theme of ['dark', 'light']) {
      const page = await open(screen, theme);
      const { insets } = screen;
      const { width } = page.viewportSize();
      const header = page.getByTestId('room-header');
      const end = page.getByTestId('room-end');
      const before = { header: await box(header), end: await box(end) };
      assert.equal(before.header.y, insets.top, `${screen.name}: the app begins at the inset`);

      // What a theme changes is the colors, not where things are.
      const variants = Object.entries(VARIANTS).slice(0, theme === 'light' ? 1 : undefined);
      for (const [name, variant] of variants) {
        const what = `${screen.name}, ${theme}, ${name}`;
        if (variant.session) await say(page, variant.session);
        else await page.evaluate(() => window.topBanner.serverLost(true));
        const text = page.getByText(variant.text, { exact: true });
        await text.waitFor(PATIENCE);
        const frame = await box(banner(page));
        assert.deepEqual([frame.x, frame.y, frame.width], [0, 0, width], `${what}: to the edges`);
        const words = await box(text);
        assert.ok(words.y >= insets.top, `${what}: the text is under the status bar (${words.y})`);
        assert.ok(words.x >= insets.left, `${what}: the text is clear of the cutout`);
        assert.ok(words.x + words.width <= width - insets.right, `${what}: and of the right`);
        // The strip behind the status bar is the banner's, its first child.
        const painted = await banner(page).evaluate((node) => {
          const at = document.elementsFromPoint(window.innerWidth - 3, 1);
          return at.some((one) => one === node.firstElementChild);
        });
        assert.ok(painted, `${what}: its color is behind the status bar`);
        const below = await box(header);
        assert.equal(below.y, frame.height, `${what}: the app begins right under the banner`);
        // The words, the space above and below them, and the line.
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
          assert.equal(
            card.y,
            insets.top + 16,
            `${what}: a call's card is clear of the status bar`
          );
          await page.evaluate(() => window.topBanner.show('modal'));
          const title = await box(page.getByTestId('modal-title'));
          assert.ok(title.y >= insets.top, `${what}: a page over the app is clear of it`);
          await page.evaluate(() => window.topBanner.show(undefined));
        }
        if (variant.session) await say(page, {});
        else await page.evaluate(() => window.topBanner.serverLost(false));
        await banner(page).waitFor({ ...PATIENCE, state: 'detached' });
        assert.deepEqual(await box(header), before.header, `${what}: back where it was`);
      }
      assert.equal(await page.evaluate(() => window.topBanner.mounts), 1, 'mounted once');
      await page.close();
    }
    console.log(`${screen.name}: every banner clear of the status bar, the app right under it`);
  }

  // Out of sight and back, with the system stopping the page in between: the
  // clock goes on, the page's timers do not.
  const away = async (page, ms) => {
    await page.evaluate((time) => {
      const set = (state) => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
        document.dispatchEvent(new Event('visibilitychange'));
      };
      const { now } = Date;
      set('hidden');
      Date.now = () => now() + time;
      set('visible');
    }, ms);
  };
  const phone = { userAgent: ANDROID_PHONE };
  {
    const page = await open(SCREENS[0], 'dark', phone);
    await say(page, { sync: 'offline', refused: true });
    await banner(page).waitFor(PATIENCE);
    await away(page, 10_000);
    await page.waitForTimeout(300);
    assert.equal(await banner(page).count(), 1, 'a short look at another app keeps the banner');
    await away(page, 3_600_000);
    assert.equal(await banner(page).count(), 0, 'what was true an hour ago is not shown');
    await page.waitForTimeout(1_500);
    assert.equal(await banner(page).count(), 0, 'nor while the app connects');
    await say(page, {});
    await page.waitForTimeout(6_000);
    assert.equal(await banner(page).count(), 0, 'nor after it did');

    await say(page, { sync: 'offline' });
    await banner(page).waitFor(PATIENCE);
    await away(page, 3_600_000);
    const from = Date.now();
    assert.equal(await banner(page).count(), 0);
    await banner(page).waitFor(PATIENCE);
    assert.ok(Date.now() - from > 3_500, 'a connection that stays down is told after a while');
    // Told at once by a backend that has waited since the return.
    await say(page, {});
    await banner(page).waitFor({ ...PATIENCE, state: 'detached' });
    await say(page, { sync: 'offline', refused: true });
    await banner(page).waitFor({ timeout: 2_000 });
    await page.close();
  }
  {
    const page = await open(SCREENS[4]);
    await say(page, { sync: 'offline', refused: true });
    await banner(page).waitFor(PATIENCE);
    await away(page, 3_600_000);
    await page.waitForTimeout(300);
    assert.equal(await banner(page).count(), 1, 'a computer goes on syncing out of sight');
    await page.close();
  }
  console.log('back after a while: no banner for what was, one for what still is');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
