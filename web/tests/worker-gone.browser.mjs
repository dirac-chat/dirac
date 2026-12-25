// The browser ends a shared worker without a word to its tabs (when memory
// runs out, say), and a panic in one of the backend's tasks leaves it unable
// to answer: with one tab open, the tab starts a new worker by itself, and
// what is on the screen stays. One that hangs is noted, and the note
// outlives the reload that cures it. Chromium alone lets a suite end a
// worker.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { device, eventually } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || !account) throw new Error('This suite needs a homeserver and test account');

const browser = await chromium.launch();
const patience = { timeout: 45_000 };
/** Far less than the wait after which the page says that something has not loaded. */
const SOON = { timeout: 20_000 };
/** A module whose one function traps, as Rust's panics do. */
const TRAP = `const trap = () => new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(
  [0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0,7,5,1,1,102,0,0,10,5,1,3,0,0,11]))).exports.f();`;
try {
  const context = await browser.newContext();
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  const outside = await device(homeserver, account);
  const rooms = [];
  for (const name of ['Harbor', 'Orchard', 'Quarry', 'Station']) {
    const title = `${name} ${Date.now()}`;
    const id = await outside.createRoom({ name: title, preset: 'private_chat' });
    await outside.send(id, `Words in the ${name}`);
    rooms.push({ id, title, words: `Words in the ${name}` });
  }
  const page = await context.newPage();
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  const timeline = page.locator('[data-message-id]');
  const words = (text) => timeline.getByText(text, { exact: true }).first();
  const open = async ({ id, title, words: text }, wait) => {
    await page
      .locator(`[data-room-id="${id}"]:not([data-testid])`)
      .getByText(title)
      .click(patience);
    await words(text).waitFor(wait);
  };
  await open(rooms[0], patience);
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await composer.click();
  await page.keyboard.type('A text not sent yet');

  const cdp = await browser.newBrowserCDPSession();
  const workers = async () => {
    const { targetInfos } = await cdp.send('Target.getTargets', {
      filter: [{ type: 'shared_worker' }, {}],
    });
    return targetInfos.filter((target) => target.type === 'shared_worker');
  };
  const worker = async (name) => (await workers()).find(({ title }) => title.includes(name));
  const run = async (name, expression) => {
    const { targetId } = await worker(name);
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: false });
    await cdp.send('Target.sendMessageToTarget', {
      sessionId,
      message: JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression } }),
    });
    await page.waitForTimeout(300);
    // Held, the session would keep the worker that ends.
    await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
    return targetId;
  };
  const replaced = (name, old) =>
    eventually(async () => {
      const now = await worker(name);
      return now !== undefined && now.targetId !== old;
    }, SOON);

  // What is on the screen stays, and is watched through the whole of it.
  const stays = async (what, act) => {
    await page.evaluate((text) => {
      const kept = /** @type {any} */ (window);
      const seen = () =>
        Array.from(document.querySelectorAll('[data-message-id]')).some((row) =>
          row.textContent.includes(text)
        );
      kept.diracGone = 0;
      const watch = () => {
        if (!seen()) kept.diracGone += 1;
        kept.diracWatch = requestAnimationFrame(watch);
      };
      watch();
    }, what);
    await act();
    const gone = await page.evaluate(() => {
      const kept = /** @type {any} */ (window);
      cancelAnimationFrame(kept.diracWatch);
      return kept.diracGone;
    });
    assert.equal(gone, 0, `"${what}" stays on the screen`);
  };

  await stays(rooms[0].words, async () => {
    const { targetId } = await worker('dirac-account');
    await cdp.send('Target.closeTarget', { targetId });
    await replaced('dirac-account', targetId);
    // Nobody touches the tab, and the room goes on.
    await outside.send(rooms[0].id, 'Said once the worker was gone');
    await words('Said once the worker was gone').waitFor(SOON);
  });
  assert.match(await composer.innerText(), /A text not sent yet/);
  await open(rooms[1], SOON);
  console.log('An account’s worker that was ended is started again, and the room goes on.');

  // As a panic does: a trap, once in a task and once in a promise nobody waits for.
  for (const inside of ['setTimeout(trap, 0)', 'Promise.resolve().then(trap)']) {
    await stays(rooms[1].words, async () => {
      const old = await run('dirac-account', `${TRAP} setTimeout(() => { ${inside}; }, 0);`);
      await replaced('dirac-account', old);
    });
    await open(rooms[2], SOON);
    await open(rooms[1], SOON);
  }
  console.log('One that broke in a task of its own is started again as well.');

  await stays(rooms[1].words, async () => {
    const { targetId } = await worker('dirac-hub');
    await cdp.send('Target.closeTarget', { targetId });
    await replaced('dirac-hub', targetId);
  });
  await open(rooms[0], SOON);
  assert.equal(await page.getByTestId('not-loaded').count(), 0);
  console.log('So is the hub.');

  // One that hangs cannot be ended from the page: it says that something has
  // not loaded, and why is in the diagnostics after the reload.
  await run('dirac-account', 'setTimeout(() => { for (;;); }, 0)');
  await page
    .locator(`[data-room-id="${rooms[3].id}"]:not([data-testid])`)
    .getByText(rooms[3].title)
    .click(patience);
  await page.getByTestId('not-loaded').waitFor({ timeout: 60_000 });
  await page.reload();
  await words(rooms[3].words).waitFor(patience);
  const kept = await page.evaluate(() => sessionStorage.getItem('dirac-diagnostics'));
  const kinds = JSON.parse(kept ?? '[]').flatMap(({ entries }) => entries.map(({ kind }) => kind));
  ['worker-gone', 'worker-hangs', 'stream-silent'].forEach((kind) =>
    assert.ok(kinds.includes(kind), `${kind} is noted: ${kinds.join(' ')}`)
  );
  console.log('One that hangs is noted, and the notes outlive the reload.');
} finally {
  await browser.close();
}
