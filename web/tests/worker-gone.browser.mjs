// The browser ends a shared worker without a word to its tabs (when memory
// runs out, say), and a panic in one of the backend's tasks leaves it unable
// to answer: with one tab open, the tab starts a new worker by itself, and
// what is on the screen stays. One that is gone again and again rests, and the
// user's Try Again wakes it; the rest of the app goes on. A tab that took a
// slow worker for gone is one tab to it still, and asks its user to stay while
// the session is renewed. One that hangs is noted, and the note outlives the
// reload that cures it. Chromium lets the suite end a worker as
// the browser does; elsewhere the worker of a development build does it.
import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { faultProxy } from './support/faultProxy.mjs';
import { device, eventually } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || !account) throw new Error('This suite needs a homeserver and test account');

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'chromium';
const browser = await launchBackendBrowser(browserName);
const proxy = await faultProxy(homeserver, { askRefresh: true });
const patience = { timeout: 45_000 };
/** Far less than the wait after which the page says that something has not loaded. */
const SOON = { timeout: 20_000 };
try {
  const context = await browser.newContext();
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
  // The tab does not hear that a worker lives, once, as if it were slow.
  await context.addInitScript(() => {
    const view = /** @type {any} */ (window);
    const Real = window.SharedWorker;
    window.SharedWorker = class extends Real {
      constructor(url, options) {
        super(url, options);
        this.port.addEventListener('message', (event) => {
          if (event.data?.t !== 'alive' || !options.name.startsWith(view.diracSlow ?? '-')) return;
          view.diracSlow = undefined;
          event.stopImmediatePropagation();
        });
      }
    };
  });
  const outside = await device(homeserver, account);
  const rooms = [];
  for (const name of ['Harbor', 'Orchard', 'Quarry', 'Station', 'Tower']) {
    const title = `${name} ${Date.now()}`;
    const id = await outside.createRoom({ name: title, preset: 'private_chat' });
    await outside.send(id, `Words in the ${name}`);
    rooms.push({ id, title, words: `Words in the ${name}` });
  }
  const page = await context.newPage();
  await page.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();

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

  // A worker's own faults, and which worker it is (`worker.ts`).
  const say = (t, worker) =>
    page.evaluate(
      (message) => {
        const channel = new BroadcastChannel('dirac-test-ends');
        channel.postMessage(message);
        channel.close();
      },
      { t, worker }
    );
  const life = (worker) =>
    page.evaluate(
      (name) =>
        new Promise((resolve) => {
          const channel = new BroadcastChannel('dirac-test-ends');
          const answer = (of) => {
            channel.close();
            resolve(of);
          };
          channel.onmessage = ({ data }) => {
            if (data.t === 'here' && data.worker === name) answer(data);
          };
          channel.postMessage({ t: 'who', worker: name });
          setTimeout(answer, 1_000);
        }),
      worker
    );
  const cdp =
    browserName === 'chromium'
      ? await /** @type {import('playwright-core').Browser} */ (browser).newBrowserCDPSession()
      : undefined;
  const end = async (worker) => {
    if (!cdp) {
      await say('end', worker);
      return;
    }
    const { targetInfos } = await cdp.send('Target.getTargets', {
      filter: [{ type: 'shared_worker' }, {}],
    });
    const { targetId } = targetInfos.find(
      ({ type, title }) => type === 'shared_worker' && title.includes(worker)
    );
    await cdp.send('Target.closeTarget', { targetId });
  };
  const replaced = async (worker, act) => {
    const old = await life(worker);
    assert.ok(old, `${worker} answers`);
    await act(worker);
    await eventually(async () => {
      const now = await life(worker);
      return now !== undefined && now.life !== old.life;
    }, SOON);
  };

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
        if (!seen() || document.querySelector('[data-testid="client-restarting"]')) {
          kept.diracGone += 1;
        }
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
    await replaced('dirac-account', end);
    // Nobody touches the tab, and the room goes on.
    await outside.send(rooms[0].id, 'Said once the worker was gone');
    await words('Said once the worker was gone').waitFor(SOON);
  });
  assert.match(await composer.innerText(), /A text not sent yet/);
  await open(rooms[1], SOON);
  console.log('An account’s worker that was ended is started again, and the room goes on.');

  // As a panic does: a trap, once in a task and once in a promise nobody waits for.
  for (const how of ['trap', 'trap-in-promise']) {
    await stays(rooms[1].words, () => replaced('dirac-account', (worker) => say(how, worker)));
    await open(rooms[2], SOON);
    await open(rooms[1], SOON);
  }
  console.log('One that broke in a task of its own is started again as well.');

  await stays(rooms[1].words, async () => {
    await replaced('dirac-hub', end);
  });
  await open(rooms[0], SOON);
  assert.equal(await page.getByTestId('not-loaded').count(), 0);
  console.log('So is the hub.');

  // Counted anew: a page starts each of its workers again three times.
  await page.reload();
  await words(rooms[0].words).waitFor(patience);
  await stays(rooms[0].words, () => replaced('dirac-account', (worker) => say('overflow', worker)));
  await open(rooms[1], SOON);
  await open(rooms[0], SOON);
  // An error of the worker's own code is no reason to end it.
  const whole = await life('dirac-account');
  await say('reject', 'dirac-account');
  await page.waitForTimeout(3_000);
  assert.equal((await life('dirac-account'))?.life, whole.life);
  console.log('One whose stack ran out is started again; one with an error of its own goes on.');

  // The tab reaches the new worker twice: it is one tab.
  await page.evaluate(() => {
    /** @type {any} */ (window).diracSlow = 'dirac-account';
  });
  await stays(rooms[0].words, () => replaced('dirac-account', end));
  await eventually(
    () => page.evaluate(() => /** @type {any} */ (window).diracSlow === undefined),
    SOON
  );
  // Past the moment the tab takes it for gone, and connects again.
  await page.waitForTimeout(5_000);
  await open(rooms[1], SOON);
  assert.equal((await life('dirac-account')).tabs, 1, 'one tab, though it came twice');
  // It has the long polls of the workers that are gone, and waits for none to run out.
  await outside.send(rooms[1].id, 'Said once it had come twice');
  await words('Said once it had come twice').waitFor(SOON);
  const asksToStay = () =>
    page.evaluate(() => {
      const leaving = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(leaving);
      return leaving.defaultPrevented;
    });
  if (proxy.renewable()) {
    assert.equal(await asksToStay(), false);
    proxy.tokens = { revokeOnRefresh: true };
    proxy.faults = { delayMs: [8_000, 8_000], paths: '/refresh$', spareRefresh: false };
    proxy.revoke();
    await outside.send(rooms[1].id, 'Said while the session is renewed');
    await eventually(asksToStay, SOON);
    await words('Said while the session is renewed').waitFor(patience);
    proxy.faults = {};
    await eventually(async () => !(await asksToStay()), SOON);
    console.log('A tab that came twice is one tab, and asks to stay while the session is renewed.');
  } else console.log('A tab that came twice is one tab. No renewal: no refresh token here.');

  // Gone once more than it is started again at once: it rests, and only what
  // was not there yet is missing.
  await stays(rooms[1].words, async () => {
    await replaced('dirac-account', (worker) => say('trap', worker));
    await say('trap', 'dirac-account');
    await page.waitForTimeout(5_000);
    assert.equal(await life('dirac-account'), undefined, 'it rests');
  });
  await page
    .locator(`[data-room-id="${rooms[4].id}"]:not([data-testid])`)
    .getByText(rooms[4].title)
    .click(patience);
  await page.getByTestId('not-loaded').waitFor({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Try Again' }).click();
  await words(rooms[4].words).waitFor(SOON);
  await page.getByTestId('not-loaded').waitFor({ state: 'detached', ...SOON });
  console.log('One that is gone again and again rests, until the user asks for it.');

  // Counted anew, and one that hangs cannot be ended from the page: it says that something has
  // not loaded, and why is in the diagnostics after the reload.
  await page.reload();
  await words(rooms[4].words).waitFor(patience);
  await say('hang', 'dirac-account');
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
  await proxy.close?.();
}
