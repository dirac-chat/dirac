// The room list an earlier run kept (`keptStart.ts`) shows before the backend
// answers. The page's workers are held back the way an older build in another
// tab holds them, by the hub's lock, so that what shows meanwhile is the kept
// list alone. It needs what the `app` suite needs, and two accounts; see the
// README.
import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, goOnUnverified, say } from './support/homeserver.mjs';
import { logOut } from './support/openSettings.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: this suite needs a homeserver and two test accounts');
  process.exit(0);
}
const engine = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const patience = { timeout: 60_000 };
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const [me, other] = await Promise.all(accounts.map((account) => device(homeserver, account)));
const HIDDEN = 'NOT-IN-THE-RECORD';
const EARLY = 'written before the backend was there';
const make = (who, name) =>
  who.createRoom({ name, topic: `${HIDDEN} topic`, preset: 'private_chat' });
const names = Array.from({ length: 24 }, (_, n) => `Berth ${String(n).padStart(2, '0')}`);
const rooms = [];
for (const name of names) {
  // One after the other: their order in the list is that of what came last.
  // eslint-disable-next-line no-await-in-loop
  rooms.push(await make(me, name));
}
await me.send(rooms[3], `${HIDDEN} text`);
const space = await me.createRoom({ name: 'Harbor', creation_content: { type: 'm.space' } });
await me.setAccountData('chat.dirac.pinned_rooms', { room_ids: [rooms[5]] });
const theirs = await make(other, 'Lighthouse');

const browser = await launchBackendBrowser(engine);
const context = await browser.newContext({ viewport: { width: 1280, height: 640 } });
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
const errors = [];

/** Notes what each frame of the page shows of its list and its rail. */
const film = () => {
  const frames = [];
  Reflect.set(window, 'diracFilm', frames);
  const look = () => {
    const list = [...document.querySelectorAll('[data-room-id]')].map((row) => [
      row.dataset.roomId,
      Math.round(row.getBoundingClientRect().top),
      row.textContent,
    ]);
    const rail = [...document.querySelectorAll('button[data-id]')].map((tile) => tile.dataset.id);
    const now = JSON.stringify({ list, rail });
    if (frames.at(-1) !== now) frames.push(now);
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
};
const open = async (path = '/home/') => {
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await goOnUnverified(page);
  await page.addInitScript(film);
  await page.goto(`${base}/#${path}`);
  return page;
};
const framesOf = async (page) =>
  (await page.evaluate(() => Reflect.get(window, 'diracFilm'))).map((frame) => JSON.parse(frame));
const row = (page, roomId) => page.locator(`[data-room-id="${roomId}"]`).first();
const signIn = async (page, account) => {
  await page.locator('input[name="usernameInput"]').fill(account.user, patience);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
};

/** Whether the browser refuses a page of this origin another write. */
const isFull = () =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open('full-or-not');
    request.onupgradeneeded = () => request.result.createObjectStore('values');
    request.onerror = () => resolve(request.error?.name === 'QuotaExceededError');
    request.onsuccess = () => {
      const database = request.result;
      const values = database.transaction('values', 'readwrite');
      values.objectStore('values').put('a value', 'key');
      values.oncomplete = () => {
        database.close();
        resolve(false);
      };
      values.onabort = () => {
        database.close();
        if (values.error?.name === 'QuotaExceededError') resolve(true);
        else reject(values.error);
      };
    };
  });

/** What lies in the databases of the kept lists, by database. */
const records = (page) =>
  page.evaluate(async () => {
    const all = (await indexedDB.databases()).filter(({ name }) => name.endsWith('::first-screen'));
    const answer = (request) =>
      new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const read = await Promise.all(
      all.map(async ({ name }) => {
        const opening = indexedDB.open(name);
        let gone = false;
        opening.onupgradeneeded = () => {
          // Deleted since it was listed: not to be made anew by this.
          gone = true;
          opening.transaction.abort();
        };
        const database = await answer(opening).catch((error) => {
          if (!gone) throw error;
        });
        if (!database) return [];
        try {
          const stores = database.transaction(['head', 'rooms']);
          const [head, kept] = await Promise.all([
            answer(stores.objectStore('head').get('head')),
            answer(stores.objectStore('rooms').getAll()),
          ]);
          return [{ name, head, rooms: kept.map((one) => JSON.parse(one)) }];
        } finally {
          database.close();
        }
      })
    );
    return read.flat();
  });
const keptIds = async (page) =>
  (await records(page)).flatMap((record) => record.rooms.map(({ roomId }) => roomId)).sort();
const holds = (page, expected, within = patience.timeout) => {
  const wanted = JSON.stringify([...expected].sort());
  return eventually(async () => JSON.stringify(await keptIds(page)) === wanted, {
    timeout: within,
  });
};

/** Holds the hub's lock, as an older build in another tab does; see `takeOver`. */
const holder = await context.newPage();
await holder.goto(`${base}/manifest.json`);
const hold = () =>
  holder.evaluate(
    () =>
      new Promise((resolve) => {
        navigator.locks.request('dirac-worker:dirac-hub', () => {
          resolve();
          return new Promise((release) => {
            Reflect.set(window, 'letGo', release);
          });
        });
      })
  );
const letGo = () => holder.evaluate(() => Reflect.get(window, 'letGo')());
/** Closes every page of the app, and has the next one wait for its backend. */
const closeAndHold = async (...pages) => {
  await Promise.all(pages.map((page) => page.close()));
  await hold();
};
const answered = (page) =>
  page.waitForFunction(
    () => !document.querySelector('[data-testid="backend-start-wait"]'),
    undefined,
    patience
  );

const mine = [...rooms, space];
try {
  // ---- Kept once the list is whole, with nothing but what the list shows.
  let page = await open('/login/');
  await signIn(page, accounts[0]);
  await row(page, rooms[0]).waitFor(patience);
  await holds(page, mine);
  let [record] = await records(page);
  const text = JSON.stringify(record);
  assert.ok(!text.includes(HIDDEN), 'a topic or a message is in the record');
  assert.ok(!/access_?token|refresh_?token/i.test(text), 'a token is in the record');
  console.log(`kept: ${text.length} bytes for ${mine.length} rooms`);

  // ---- Shown while no backend answers; a room opens and a message waits.
  await closeAndHold(page);
  const began = Date.now();
  page = await open();
  await row(page, rooms[0]).waitFor({ timeout: 10_000 });
  console.log(`shown ${Date.now() - began} ms after the page was asked for`);
  await page.locator(`button[data-id="${space}"]`).waitFor({ timeout: 5_000 });
  await row(page, rooms[2]).click();
  await page.waitForURL(/#\/home\/.+/, patience);
  await page.getByTestId('backend-start-wait').waitFor(patience);
  assert.equal(await page.getByRole('button', { name: 'Join', exact: true }).count(), 0);
  await say(page, EARLY);
  await pause(1_000);
  assert.ok(await row(page, rooms[2]).isVisible(), 'the list stays while it waits');
  await letGo();
  await answered(page);
  // What the room allows was long in coming, so the box took a draft only: it
  // is still there, and goes out with the next Enter.
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await page.locator('[aria-label="Send"][aria-disabled="false"]').waitFor(patience);
  assert.equal((await composer.innerText()).trim(), EARLY, 'the draft is gone');
  await composer.click();
  await page.keyboard.press('Enter');
  await eventually(async () => {
    const events = await me.latest(rooms[2]);
    return events.filter(({ content }) => content?.body === EARLY).length === 1;
  }, patience);
  await holds(page, mine);

  // ---- Nothing moves when nothing changed: the real list takes its place.
  await pause(4_000);
  await closeAndHold(page);
  page = await open();
  await row(page, rooms[0]).waitFor({ timeout: 10_000 });
  await row(page, rooms[5]).hover();
  await page.mouse.wheel(0, 240);
  await pause(700);
  const scrolled = await framesOf(page);
  assert.notDeepEqual(
    scrolled.at(-1).list,
    scrolled.find(({ list }) => list.length > 0).list,
    'the list was scrolled'
  );
  await letGo();
  await answered(page);
  await pause(6_000);
  const still = (await framesOf(page)).slice(scrolled.length - 1);
  still.forEach((frame) => assert.deepEqual(frame, still[0], 'something moved'));

  // ---- What changed elsewhere changes in place, and nothing else goes.
  await closeAndHold(page);
  await me.setState(rooms[7], 'm.room.name', '', { name: 'Berth 07 east' });
  await me.post(`/rooms/${encodeURIComponent(rooms[9])}/leave`, {});
  // The list goes by name and holds only the rows in sight: so new ones come high.
  const added = await make(me, 'Berth 01 b');
  page = await open();
  await row(page, rooms[9]).waitFor({ timeout: 10_000 });
  await letGo();
  await row(page, added).waitFor(patience);
  await eventually(async () => (await row(page, rooms[9]).count()) === 0, patience);
  await eventually(
    async () => (await row(page, rooms[7]).textContent()).includes('Berth 07 east'),
    patience
  );
  const frames = await framesOf(page);
  const first = frames.findIndex(({ list }) => list.length > 0);
  const steady = [rooms[0], rooms[5], rooms[10]];
  frames.slice(first).forEach(({ list, rail }) => {
    const ids = list.map(([roomId]) => roomId);
    steady.forEach((roomId) => assert.ok(ids.includes(roomId), 'a room that stayed went'));
    assert.ok(rail.includes(space), 'the space went');
  });
  const now = mine.filter((roomId) => roomId !== rooms[9]).concat(added);
  await holds(page, now);

  // ---- A room left here is gone from the record at once.
  await row(page, added).click({ button: 'right' });
  await page.getByRole('button', { name: 'Leave Room', exact: true }).click();
  await page.getByRole('button', { name: 'Leave', exact: true }).click();
  await row(page, added).waitFor({ state: 'detached', ...patience });
  const left = now.filter((roomId) => roomId !== added);
  await holds(page, left, 3_000);

  // ---- Two tabs: one backend writes for both, and goes on without the first.
  const second = await open();
  await row(second, rooms[0]).waitFor(patience);
  await page.close();
  const later = await make(me, 'Berth 02 b');
  await row(second, later).waitFor(patience);
  await holds(second, [...left, later], 5_000);
  page = second;

  // ---- A record of another version of Dirac is not shown, and is made anew.
  await closeAndHold(page);
  await holder.evaluate(async () => {
    const { name } = (await indexedDB.databases()).find((one) =>
      one.name.endsWith('::first-screen')
    );
    await new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const stores = request.result.transaction('head', 'readwrite');
        const head = stores.objectStore('head');
        const kept = head.get('head');
        kept.onsuccess = () => {
          head.put(JSON.stringify({ ...JSON.parse(kept.result), protocol: 1 }), 'head');
        };
        stores.oncomplete = () => {
          request.result.close();
          resolve();
        };
      };
    });
  });
  page = await open();
  await page.getByTestId('backend-start-wait').waitFor(patience);
  assert.equal(await page.locator('[data-room-id]').count(), 0, 'shown from another version');
  await letGo();
  await row(page, rooms[0]).waitFor(patience);
  await eventually(async () => {
    [record] = await records(page);
    return record && JSON.parse(record.head).protocol > 1;
  }, patience);
  await holds(page, [...left, later]);

  // ---- A browser that keeps nothing readable starts as it did before.
  await closeAndHold(page);
  await letGo();
  page = await context.newPage();
  await goOnUnverified(page);
  await page.addInitScript(() => {
    IDBFactory.prototype.databases = () => Promise.reject(new Error('refused'));
  });
  await page.goto(`${base}/#/home/`);
  await row(page, rooms[0]).waitFor(patience);

  // ---- A full disk: what is shown stays, and goes on once there is space.
  // (That a list that cannot be written is deleted: `first_screen.rs`.)
  if (engine === 'chromium' || engine === 'msedge') {
    await page.close();
    page = await open();
    await row(page, rooms[0]).waitFor(patience);
    await holds(page, [...left, later]);
    const cdp = await context.newCDPSession(page);
    const { origin } = new URL(base);
    await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1 });
    // Chromium goes by the space it last counted for up to 30 s.
    await eventually(() => holder.evaluate(isFull), patience);
    const before = (await framesOf(page)).length;
    const crowd = await make(me, 'Berth 03 b');
    await pause(5_000);
    (await framesOf(page)).slice(before - 1).forEach(({ list }) => {
      const ids = list.map(([roomId]) => roomId);
      steady.forEach((roomId) => assert.ok(ids.includes(roomId), 'a room went with the space'));
    });
    await cdp.send('Storage.overrideQuotaForOrigin', { origin });
    await row(page, crowd).waitFor(patience);
    // After a write that failed the next one waits a minute.
    await holds(page, [...left, later, crowd], 100_000);
    await me.post(`/rooms/${encodeURIComponent(crowd)}/leave`, {});
    await row(page, crowd).waitFor({ state: 'detached', ...patience });
    await holds(page, [...left, later]);
  }

  // ---- Signed out: the record is gone, and the next account sees none of it.
  await page.close();
  page = await open();
  await row(page, rooms[0]).waitFor(patience);
  await logOut(page, patience);
  await eventually(async () => (await records(page)).length === 0, patience);
  await signIn(page, accounts[1]);
  await row(page, theirs).waitFor(patience);
  await holds(page, [theirs]);
  await closeAndHold(page);
  page = await open();
  await row(page, theirs).waitFor({ timeout: 10_000 });
  await letGo();
  await answered(page);
  await pause(3_000);
  (await framesOf(page)).forEach(({ list, rail }) => {
    list.forEach(([roomId]) => assert.equal(roomId, theirs, 'a room of the account before'));
    assert.ok(!rail.includes(space));
  });

  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
