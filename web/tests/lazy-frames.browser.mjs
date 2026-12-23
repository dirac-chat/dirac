// Full-screen frames (a picture viewer, the settings) on a phone while their
// code loads: the frame has a close control, Back returns to the page under
// it, and once the code is there Back closes the frame exactly once.
import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.LAZY_FRAMES_TEST_BROWSER ?? 'msedge');
const base = process.env.LAZY_FRAMES_TEST_URL ?? 'http://127.0.0.1:8086';
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 800 }, hasTouch: true });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  /** Each chunk's requests: held until released, failed, or let through. */
  const chunks = {
    viewer: { pattern: /lazyFrameViewer[^/]*\.js(\?.*)?$/, mode: 'hold', held: [], requests: 0 },
    settings: {
      pattern: /lazyFrameSettings[^/]*\.js(\?.*)?$/,
      mode: 'hold',
      held: [],
      requests: 0,
    },
  };
  for (const chunk of Object.values(chunks)) {
    await page.route(chunk.pattern, (route) => {
      chunk.requests += 1;
      if (chunk.mode === 'fail') return route.abort('internetdisconnected');
      if (chunk.mode === 'hold') {
        chunk.held.push(route);
        return undefined;
      }
      return route.continue();
    });
  }
  const release = async (chunk) => {
    chunk.mode = 'pass';
    await Promise.all(chunk.held.splice(0).map((route) => route.continue()));
  };

  await page.goto(`${base}/tests/lazy-frames.html`);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const output = (id) => page.getByTestId(id);
  const dialog = page.getByRole('dialog');
  const frameClose = dialog.locator('[data-lazy-frame-waiting]').getByRole('button', {
    name: 'Close',
  });
  /** How many surface entries are stacked on the current history entry. */
  const depth = () =>
    page.evaluate(() => {
      const state = window.history.state;
      return state && typeof state === 'object' ? state.__diracModalHistoryDepth ?? 0 : 0;
    });
  const waitForDepth = async (wanted, what) => {
    const until = Date.now() + 5000;
    for (;;) {
      const now = await depth();
      if (now === wanted) return;
      if (Date.now() > until) assert.fail(`${what}: history depth ${now}, wanted ${wanted}`);
      await page.waitForTimeout(25);
    }
  };
  const back = () => page.evaluate(() => window.history.back());
  const expectText = async (id, value) => {
    const until = Date.now() + 5000;
    for (;;) {
      const now = await output(id).textContent();
      if (now === value) return;
      if (Date.now() > until) assert.fail(`${id}: ${now}, wanted ${value}`);
      await page.waitForTimeout(25);
    }
  };
  /** The frame is gone, the room under it shows, and the history is the room's. */
  const backInRoom = async (kind, closes, what) => {
    await expectText(kind, 'closed');
    await dialog.waitFor({ state: 'detached' });
    await waitForDepth(0, what);
    // Nothing goes back once more on its own, past the room.
    await page.waitForTimeout(400);
    assert.equal(await output('route').textContent(), '?room=1', `${what}: the room shows`);
    assert.equal(await output(`${kind}-closes`).textContent(), String(closes), `${what}: closes`);
    assert.equal(await depth(), 0, `${what}: no entry left`);
  };

  await button('Go to room').click();
  await expectText('route', '?room=1');

  // --- Settings whose code failed to load: Back still closes them. ---
  chunks.settings.mode = 'fail';
  await button('Open settings').click();
  await page.getByText("Settings couldn't be loaded", { exact: true }).waitFor();
  // The frame that waited gives its entry back first, then the failure takes one.
  await page.waitForTimeout(400);
  await waitForDepth(1, 'settings after a failed load take Back');
  await back();
  await backInRoom('settings', 1, 'Back after a failed settings load');
  chunks.settings.mode = 'hold';

  for (const [kind, label, content, closesBefore] of [
    ['viewer', 'Open viewer', 'Viewer content', 0],
    ['settings', 'Open settings', 'Settings content', 1],
  ]) {
    const chunk = chunks[kind];
    let closes = Number(closesBefore);

    // Held indefinitely: the frame has a close control, and Back closes it.
    await button(label).click();
    await frameClose.waitFor();
    await waitForDepth(1, `${kind} loading takes Back`);
    assert.ok(chunk.requests >= 1, `${kind}: its code was asked for`);
    await back();
    closes += 1;
    await backInRoom(kind, closes, `Back while the ${kind} loads`);

    // The close control closes it too, and gives its entry back.
    await button(label).click();
    await frameClose.waitFor();
    await waitForDepth(1, `${kind} loading takes Back again`);
    await frameClose.click();
    closes += 1;
    await backInRoom(kind, closes, `Close while the ${kind} loads`);

    // The code comes while the frame waits: the content takes over Back, with
    // one entry, and one Back closes the frame.
    await button(label).click();
    await frameClose.waitFor();
    await waitForDepth(1, `${kind} waiting before its code comes`);
    await release(chunk);
    await page.getByText(content, { exact: true }).waitFor();
    assert.equal(await frameClose.count(), 0, `${kind}: the waiting frame gave way`);
    await page.waitForTimeout(400);
    assert.equal(await depth(), 1, `${kind}: one entry once its content shows`);
    await back();
    closes += 1;
    await backInRoom(kind, closes, `Back once the ${kind} has loaded`);

    // Loaded already: as before, the content alone handles Back, once.
    await button(label).click();
    await page.getByText(content, { exact: true }).waitFor();
    assert.equal(await frameClose.count(), 0, `${kind}: no waiting frame once loaded`);
    await waitForDepth(1, `${kind} loaded takes Back`);
    await back();
    closes += 1;
    await backInRoom(kind, closes, `Back on the loaded ${kind}`);
  }

  assert.deepEqual(errors, [], 'unexpected page errors');
  console.log('Full-screen frames close by Back and by their control while their code loads.');
} finally {
  await browser.close();
}
