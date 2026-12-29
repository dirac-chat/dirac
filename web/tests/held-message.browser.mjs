// A room opened at a message this device already has, from a link or a search
// say, shows that message at once, however long the homeserver takes to say
// what is around it; the others then come in around it, and it keeps its
// place on the screen. If the homeserver does not answer, the message stays,
// and the rest is asked for again. After an update's reload the message that was
// being read comes back alone in the same way: at once in the place it had, where
// it stays as the others come. One the user has scrolled while it was alone, as
// one taller than the view can be, stays where they left it.
import assert from 'node:assert/strict';
import { faultProxy } from './support/faultProxy.mjs';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || !account) throw new Error('This suite needs a homeserver and test account');

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'chromium';
const browser = await launchBackendBrowser(browserName);
// It refuses what a link leads to, after a while: no preview stays below one.
const previews = await faultProxy(homeserver, {
  faults: { delayMs: [2_000, 2_000], forbiddenShare: 1, paths: '/preview_url$' },
});
const proxy = await faultProxy(previews.url);
const patience = { timeout: 45_000 };
/** How long the homeserver takes to say what is around a message. */
const SLOW_MS = 12_000;
/** Far less than that. */
const SOON = { timeout: 8_000 };
const CONTEXT = '/context/';
/** A message is in its place within this many pixels. */
const NEAR = 4;
const MESSAGES = 160;
/** One message much taller than the view. */
const TALL = 90;
/** One with a link, below which a preview is looked for. */
const LINK = 55;
try {
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [proxy.url],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  const outside = await device(homeserver, account);
  const title = `Archive ${Date.now()}`;
  const room = await outside.createRoom({ name: title, preset: 'private_chat' });
  const sent = [];
  for (let n = 0; n < MESSAGES; n += 1) {
    const lines = Array.from({ length: n === TALL ? 60 : 0 }, (_, line) => `Line ${line}`);
    if (n === LINK) lines.push('https://page.example/archive');
    sent.push(await outside.send(room, [`Page ${n} of the archive`, ...lines].join('\n')));
  }

  const page = await context.newPage();
  await page.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  const row = (n) =>
    page
      .locator('[data-message-id]')
      .getByText(new RegExp(`^Page ${n} of the archive`))
      .first();
  const entry = page.locator(`[data-room-id="${room}"]:not([data-testid])`).getByText(title);
  await entry.click(patience);
  await row(MESSAGES - 1).waitFor(patience);
  // Read back to the start, so that this device has every message.
  await row(MESSAGES - 1).hover();
  const deadline = Date.now() + 60_000;
  while (!(await row(0).isVisible())) {
    assert.ok(Date.now() < deadline, 'the room pages back to its start');
    await page.mouse.wheel(0, -4_000);
    await page.waitForTimeout(100);
  }

  /** Opens the room at a message, as a link to it does. */
  const openAt = async (n) => {
    await page.goto(`${base}/#/home/${encodeURIComponent(room)}/${encodeURIComponent(sent[n])}`);
  };
  const reload = async () => {
    await page.goto(`${base}/#/home/`);
    await page.reload();
    await entry.waitFor(patience);
  };
  /**
   * Watches in every frame that the message is there, and where: its words, or
   * its upper edge. Alone it has its sender's name above the words, which the
   * message before it takes over. It looks last before the frame is painted,
   * after the page has put a row that changed its height back in place.
   */
  const watch = (n, part = 'words') =>
    page.evaluate(
      ([text, watched]) => {
        const view = /** @type {any} */ (window);
        view.diracSeen = { gone: 0, places: [] };
        const look = () => {
          const shown = Array.from(document.querySelectorAll('[data-message-id]')).find((each) =>
            each.textContent.includes(text)
          );
          if (!shown) view.diracSeen.gone += 1;
          else {
            const place = watched === 'top' ? shown : shown.querySelector('[data-message-text]');
            view.diracSeen.places.push(Math.round(place.getBoundingClientRect().top));
          }
        };
        const next = () => {
          // Those who watch for sizes are told in the order they began to.
          const sizes = new ResizeObserver(() => {
            sizes.disconnect();
            look();
          });
          sizes.observe(document.documentElement);
          view.diracWatch = requestAnimationFrame(next);
        };
        next();
      },
      [`Page ${n} of the archive`, part]
    );
  const seen = () =>
    page.evaluate(() => {
      const view = /** @type {any} */ (window);
      cancelAnimationFrame(view.diracWatch);
      const { gone, places } = view.diracSeen;
      const moved = Math.max(...places) - Math.min(...places);
      return { gone, moved, last: places.at(-1), height: window.innerHeight };
    });
  const asked = () =>
    proxy.log.filter(({ method, path }) => method === 'GET' && path.includes(CONTEXT)).length;

  await reload();
  proxy.faults = { delayMs: [SLOW_MS, SLOW_MS], paths: CONTEXT };
  await openAt(40);
  const started = Date.now();
  await row(40).waitFor(SOON);
  assert.equal(asked(), 0, 'the homeserver has not answered yet');
  console.log(`A held message shows after ${Date.now() - started} ms.`);
  await watch(40);
  // The answer: what comes before and after it.
  await row(39).waitFor({ timeout: SLOW_MS + 20_000 });
  await row(41).waitFor(SOON);
  await page.waitForTimeout(1_500);
  const { gone, moved, last, height } = await seen();
  assert.equal(gone, 0, 'the message stays in every frame');
  assert.ok(moved <= NEAR, `it stands still in every frame: moved by ${moved}`);
  assert.ok(last > 0 && last < height, `it is on the screen: at ${last} of ${height}`);
  const numbers = await page.locator('[data-message-id]').allInnerTexts();
  const order = numbers
    .map((text) => /Page (\d+) of the archive/.exec(text)?.[1])
    .filter((n) => n !== undefined)
    .map(Number);
  assert.deepEqual(
    order,
    order.map((_, index) => order[0] + index),
    'every message once, in order'
  );
  console.log('The others come in around it, each once, and it stays where it can be read.');
  // They come a page at a time.
  for (const n of [50, LINK, TALL]) await row(n).waitFor({ timeout: 2 * SLOW_MS + 20_000 });
  /** What an update's reload notes of two of them, as they are among the others. */
  const among = await page.evaluate(
    (ids) =>
      Object.fromEntries(
        ids.map(([n, id]) => {
          const shown = document.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
          const words = shown.querySelector('[data-message-text]').getBoundingClientRect().top;
          return [n, words - shown.closest('[data-item-id]').getBoundingClientRect().top];
        })
      ),
    [50, LINK, TALL].map((n) => [n, sent[n]])
  );

  // No answer: the message stays, and what is around it is asked for again.
  await reload();
  proxy.faults = { unavailableShare: 1, paths: CONTEXT };
  await openAt(70);
  await row(70).waitFor(SOON);
  await page.waitForTimeout(4_000);
  assert.ok(await row(70).isVisible(), 'it stays without an answer');
  await watch(70);
  proxy.faults = {};
  await row(69).waitFor(patience);
  await row(71).waitFor(patience);
  assert.equal((await seen()).gone, 0, 'and once the homeserver answers');
  console.log('Without an answer it stays, and the rest comes once the homeserver is back.');

  /**
   * Reloads as an update does, with the message that was being read and how far
   * down it was. `words`: how far down in it they began, which older ones did not say.
   */
  const reloadReading = async (n, top, words) => {
    await reload();
    proxy.faults = { delayMs: [SLOW_MS, SLOW_MS], paths: CONTEXT };
    await page.evaluate(
      ({ hash, position }) => {
        window.sessionStorage.setItem(
          'dirac.updateCarry',
          JSON.stringify({ at: Date.now(), drafts: [], positions: [position] })
        );
        window.history.replaceState(null, '', hash);
      },
      {
        hash: `#/home/${encodeURIComponent(room)}`,
        position: { account: outside.userId, roomId: room, eventId: sent[n], top, words },
      }
    );
    await page.reload();
    await row(n).waitFor(SOON);
    assert.equal(await page.locator('[data-message-id]').count(), 1, 'it is there alone');
  };
  const topOf = (n) =>
    page.evaluate((id) => {
      const timeline = document.querySelector('[data-testid="timeline"]');
      const shown = timeline.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
      return shown.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
    }, sent[n]);
  const othersCame = async (n) => {
    await row(n - 1).waitFor({ timeout: SLOW_MS + 20_000 });
    await row(n + 1).waitFor(SOON);
    await page.waitForTimeout(500);
  };
  const PLACE = 60;

  await reloadReading(50, PLACE);
  const alone = await topOf(50);
  assert.ok(Math.abs(alone - PLACE) <= NEAR, `alone it is where it was being read: at ${alone}`);
  await watch(50, 'top');
  await othersCame(50);
  const read = await seen();
  assert.equal(read.gone, 0, 'the message being read stays in every frame');
  assert.ok(read.moved <= NEAR, `it stands still as the others come: moved by ${read.moved}`);
  const back = await topOf(50);
  assert.ok(Math.abs(back - PLACE) <= NEAR, `it is where it was being read: at ${back}`);
  console.log('After an update the message being read is in its place at once, and stays there.');

  // Its words are held from the start where the page says where they began,
  // whatever of it is still to load, or goes, below them.
  for (const n of [50, LINK]) {
    await reloadReading(n, PLACE, among[n]);
    const name = (await topOf(n)) - PLACE;
    assert.ok(name < -10, `alone its sender's name is above the place of ${n}: by ${name}`);
    await watch(n);
    await othersCame(n);
    const held = await seen();
    assert.equal(held.gone, 0, `${n}, whose words are held, stays in every frame`);
    assert.ok(held.moved <= NEAR, `the words of ${n} stand still: moved by ${held.moved}`);
    const same = await topOf(n);
    assert.ok(Math.abs(same - PLACE) <= NEAR, `${n} is where it was being read: at ${same}`);
  }
  console.log('Its words stand still, too, when the message before it takes its name over.');

  // Without a wheel or a key it is an assistive tool's scroll, or a dragged bar's.
  const timeline = page.getByTestId('timeline');
  const ways = {
    tool: () => timeline.evaluate((scroll) => scroll.scrollBy(0, 200)),
    key: async () => {
      await timeline.evaluate((scroll) => {
        scroll.tabIndex = -1;
        scroll.focus();
      });
      await page.keyboard.press('PageDown');
    },
    wheel: async () => {
      await timeline.hover();
      await page.mouse.wheel(0, 200);
    },
  };
  for (const [way, scrollOn] of Object.entries(ways)) {
    await reloadReading(TALL, PLACE, among[TALL]);
    await scrollOn();
    await page.waitForTimeout(1_000);
    const scrolled = await topOf(TALL);
    assert.ok(scrolled < PLACE - 100, `the user scrolls it by ${way} while alone: to ${scrolled}`);
    assert.equal(await page.locator('[data-message-id]').count(), 1, 'the others are to come');
    await watch(TALL, 'top');
    await row(TALL + 1).waitFor({ timeout: SLOW_MS + 20_000 });
    await page.waitForTimeout(1_500);
    const taken = await seen();
    assert.ok(taken.moved <= NEAR, `${way}: it is not taken from the user: by ${taken.moved}`);
    const left = await topOf(TALL);
    assert.ok(Math.abs(left - scrolled) <= NEAR, `${way}: it is where the user left it: ${left}`);
  }
  // Those before it are drawn once the view comes near them.
  await page.mouse.wheel(0, -400);
  await row(TALL - 1).waitFor(patience);
  console.log('Once the user has scrolled, the message stays where it is as the others come.');
} finally {
  await browser.close();
  await proxy.close?.();
  await previews.close?.();
}
