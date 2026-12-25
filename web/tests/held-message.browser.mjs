// A room opened at a message this device already has, from a link or a search
// say, shows that message at once, however long the homeserver takes to say
// what is around it; the others then come in around it, and it keeps its
// place on the screen. If the homeserver does not answer, the message stays,
// and the rest is asked for again. After an update's reload the message that was
// being read comes back alone in the same way: it goes to the place it had once
// the others are there, but not if the user has scrolled or followed a link to it.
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
const proxy = await faultProxy(homeserver);
const patience = { timeout: 45_000 };
/** How long the homeserver takes to say what is around a message. */
const SLOW_MS = 12_000;
/** Far less than that. */
const SOON = { timeout: 8_000 };
const CONTEXT = '/context/';
const MESSAGES = 160;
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
    sent.push(await outside.send(room, `Page ${n} of the archive`));
  }

  const page = await context.newPage();
  await page.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  const row = (n) =>
    page
      .locator('[data-message-id]')
      .getByText(`Page ${n} of the archive`, { exact: true })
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
  /** Watches in every frame that the message is there, and where. */
  const watch = (n) =>
    page.evaluate((text) => {
      const view = /** @type {any} */ (window);
      view.diracSeen = { gone: 0, tops: [] };
      const look = () => {
        const shown = Array.from(document.querySelectorAll('[data-message-id]')).find((each) =>
          each.textContent.includes(text)
        );
        if (!shown) view.diracSeen.gone += 1;
        else view.diracSeen.tops.push(Math.round(shown.getBoundingClientRect().top));
        view.diracWatch = requestAnimationFrame(look);
      };
      look();
    }, `Page ${n} of the archive`);
  const seen = () =>
    page.evaluate(() => {
      const view = /** @type {any} */ (window);
      cancelAnimationFrame(view.diracWatch);
      const { gone, tops } = view.diracSeen;
      return { gone, first: tops[0], last: tops.at(-1), height: window.innerHeight };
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
  const { gone, last, height } = await seen();
  assert.equal(gone, 0, 'the message stays in every frame');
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

  /** Reloads as an update does, with the message that was being read and how far down it was. */
  const reloadReading = async (n, top) => {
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
        position: { account: outside.userId, roomId: room, eventId: sent[n], top },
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
  assert.ok((await topOf(50)) > PLACE + 100, 'alone it is at the foot of the view');
  await othersCame(50);
  const back = await topOf(50);
  assert.ok(Math.abs(back - PLACE) <= 4, `it is where it was being read: at ${back}`);
  console.log('After an update the message being read goes to its place with the others.');

  await reloadReading(90, PLACE);
  await page.getByTestId('timeline').hover();
  await page.mouse.wheel(0, 40);
  await page.waitForTimeout(200);
  await page.evaluate((id) => {
    const view = /** @type {any} */ (window);
    view.diracLit = false;
    const look = () => {
      const shown = document.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
      const lit = shown?.getAnimations({ subtree: true }) ?? [];
      if (lit.some((each) => /highlight/i.test(/** @type {any} */ (each).animationName ?? '')))
        view.diracLit = true;
      view.diracWatch = requestAnimationFrame(look);
    };
    look();
  }, sent[90]);
  await openAt(90);
  await page.waitForFunction(() => /** @type {any} */ (window).diracLit, null, SOON);
  assert.equal(await page.locator('[data-message-id]').count(), 1, 'the others are still to come');
  await othersCame(90);
  const linked = await topOf(90);
  assert.ok(Math.abs(linked - PLACE) > 4, `not where it was being read: at ${linked}`);
  console.log('Once the user has scrolled, a link to it leads there as any link does.');
} finally {
  await browser.close();
  await proxy.close?.();
}
