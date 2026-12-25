// Search results never disappear while their query stays the same: a frame
// by frame record of the search beside the room and of the full page, over a
// space of 32 rooms (8 encrypted), while new messages keep coming in and the
// homeserver, behind a proxy (`support/faultProxy.mjs`), answers late, out
// of order, with 429 and 502, or not at all. Every frame, the rows on screen
// and the count are read; a row shown once must stay shown unless its message
// was deleted, the list never empties, the count never goes down (but for a
// deletion) nor reads 0 after more. A new query keeps the old rows on screen
// until it answers. It needs what the `search` suite needs; see the README.
// With RESULTS_STABLE_PROBE=1 it only reports what it sees.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { faultProxy } from './support/faultProxy.mjs';
import {
  continueForNow,
  device,
  eventually,
  goOnUnverified,
  keepLinkPreviewsOff,
} from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const probe = process.env.RESULTS_STABLE_PROBE === '1';

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };
/** Rooms of the space that are not encrypted, and those that are. */
const PUBLIC_ROOMS = 24;
const ENCRYPTED_ROOMS = 8;
/** Matching messages in each room that is not encrypted, before sign-in. */
const EARLY = 3;
/** How long each phase of faults lasts, with messages coming in. */
const PHASE_MS = 12_000;

const errors = [];
const results = [];
/** @type {import('playwright-core').Page | undefined} */
let page;
const check = (ok, what, seen) => {
  results.push({ ok, what, seen });
  console.log(`${ok ? 'ok' : 'NOT'} ${what} ${JSON.stringify(seen)}`);
  if (!probe) assert.ok(ok, `${what}: ${JSON.stringify(seen)}`);
};

/**
 * Reads the list `root` every frame: the rows on screen and the count. A row
 * seen once and gone later, a frame with no rows after some, and a count
 * lower than before are written down, with what was deleted on purpose
 * (`window.__sampler.deleted`) left out.
 */
const startSampler = (p, root) =>
  p.evaluate((selector) => {
    const state = {
      frames: 0,
      seen: new Set(),
      deleted: new Set(),
      vanished: [],
      emptyFrames: 0,
      countDrops: [],
      zeroCounts: 0,
      maxRows: 0,
      maxCount: 0,
      running: true,
    };
    /** @type {any} */ (window).__sampler = state;
    const frame = () => {
      if (!state.running) return;
      state.frames += 1;
      const list = document.querySelector(selector);
      const ids = new Set(
        [...(list?.querySelectorAll('[data-testid="search-result"]') ?? [])].map((row) =>
          row.getAttribute('data-event-id')
        )
      );
      state.seen.forEach((id) => {
        if (!ids.has(id) && !state.deleted.has(id)) {
          state.vanished.push({ id, frame: state.frames });
          state.seen.delete(id);
        }
      });
      ids.forEach((id) => state.seen.add(id));
      if (ids.size === 0 && state.maxRows > 0) state.emptyFrames += 1;
      state.maxRows = Math.max(state.maxRows, ids.size);
      const text = list?.querySelector('[data-testid="search-result-count"]')?.textContent ?? '';
      const count = text === 'No results' ? 0 : Number.parseInt(text, 10);
      if (Number.isFinite(count)) {
        if (count === 0 && state.maxCount > 0) state.zeroCounts += 1;
        if (count < state.maxCount - state.deleted.size) {
          state.countDrops.push({ from: state.maxCount, to: count, frame: state.frames });
        }
        state.maxCount = Math.max(state.maxCount, count);
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }, root);

const readSampler = (p) =>
  p.evaluate(() => {
    const state = /** @type {any} */ (window).__sampler;
    return {
      frames: state.frames,
      rows: state.seen.size,
      vanished: state.vanished.length,
      vanishedIds: state.vanished.slice(0, 5),
      emptyFrames: state.emptyFrames,
      countDrops: state.countDrops.length,
      countDropsSeen: state.countDrops.slice(0, 5),
      zeroCounts: state.zeroCounts,
      maxCount: state.maxCount,
    };
  });

const stopSampler = (p) =>
  p.evaluate(() => {
    /** @type {any} */ (window).__sampler.running = false;
  });

const run = async () => {
  const proxy = await faultProxy(homeserver);
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  await me.setAccountData('m.direct', {});
  const space = await me.createRoom({
    name: 'Lighthouse',
    preset: 'public_chat',
    creation_content: { type: 'm.space' },
  });
  await friend.join(space);
  const publicRooms = [];
  const encryptedRooms = [];
  for (let i = 0; i < PUBLIC_ROOMS + ENCRYPTED_ROOMS; i += 1) {
    const encrypted = i >= PUBLIC_ROOMS;
    // eslint-disable-next-line no-await-in-loop
    const roomId = await me.createRoom({
      name: `${encrypted ? 'Vault' : 'Quay'} ${i + 1}`,
      preset: encrypted ? 'private_chat' : 'public_chat',
      ...(encrypted
        ? {
            initial_state: [
              {
                type: 'm.room.encryption',
                state_key: '',
                content: { algorithm: 'm.megolm.v1.aes-sha2' },
              },
            ],
          }
        : {}),
    });
    // eslint-disable-next-line no-await-in-loop
    if (encrypted) await me.invite(roomId, friend.userId);
    // eslint-disable-next-line no-await-in-loop
    await friend.join(roomId);
    // eslint-disable-next-line no-await-in-loop
    await me.setState(space, 'm.space.child', roomId, { via: [me.server] });
    (encrypted ? encryptedRooms : publicRooms).push(roomId);
  }
  for (let n = 1; n <= EARLY; n += 1) {
    // eslint-disable-next-line no-restricted-syntax
    for (const roomId of publicRooms) {
      // eslint-disable-next-line no-await-in-loop
      await (n % 2 ? me : friend).send(roomId, `beacon ${n} in the quay`);
    }
  }

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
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
  page = await context.newPage();
  const p = page;
  await keepLinkPreviewsOff(p);
  await goOnUnverified(p);
  p.on('pageerror', (error) => errors.push(error.message));
  await p.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await p.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await p.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await p.getByRole('button', { name: 'Sign In', exact: true }).click();
  await p.locator(`[data-id="${space}"]`).first().waitFor(PATIENCE);
  await p
    .getByTestId('verify-later')
    .waitFor({ timeout: 20_000 })
    .then(() => continueForNow(p, PATIENCE))
    .catch(() => {});

  // The encrypted rooms' messages come while this device is signed in, so
  // that it indexes them as they arrive.
  const sent = [];
  const deletedIds = new Set();
  const say = async (who, roomId, text) => {
    const id = await who.send(roomId, text);
    sent.push({ id, roomId, who });
    return id;
  };
  // The words of the late homeserver's step first, on their own: a room's
  // latest message is the one this device surely indexes at once.
  // eslint-disable-next-line no-restricted-syntax
  for (const roomId of encryptedRooms) {
    // eslint-disable-next-line no-await-in-loop
    await friend.send(roomId, 'lantern in the vault');
  }
  await p.waitForTimeout(3_000);
  // eslint-disable-next-line no-restricted-syntax
  for (const roomId of encryptedRooms) {
    // eslint-disable-next-line no-await-in-loop
    await say(friend, roomId, 'beacon in the vault');
    // eslint-disable-next-line no-await-in-loop
    await say(me, roomId, 'beacon answered from the vault');
  }
  // Newer than those of the vaults: the homeserver's rows go above them.
  // eslint-disable-next-line no-restricted-syntax
  for (const roomId of publicRooms.slice(0, 6)) {
    // eslint-disable-next-line no-await-in-loop
    await friend.send(roomId, 'lantern on the quay');
  }

  await p.locator(`[data-id="${space}"]`).first().click();
  await p.locator(`[data-room-id="${publicRooms[0]}"]`).first().click();
  const drawer = p.getByTestId('members-drawer');
  if ((await drawer.count()) === 0) {
    await p.getByRole('button', { name: 'Members', exact: true }).click();
  }
  const bar = () => p.getByRole('textbox', { name: 'Search messages' }).first();
  const column = p.getByTestId('search-column');
  await bar().waitFor(PATIENCE);
  await bar().click();
  await bar().fill('beacon');
  await bar().press('Enter');
  await column.waitFor(PATIENCE);
  // Until both searches found what was sent (the homeserver indexes in a
  // moment): asked again meanwhile.
  await eventually(
    async () => {
      const shown = await column.locator('[data-testid="search-result"]').count();
      const vault = await column
        .locator(`[data-testid="search-result"][data-event-id="${sent.at(-1).id}"]`)
        .count();
      if (shown >= 20 && vault > 0) return true;
      await bar().click();
      await bar().press('Enter');
      await p.waitForTimeout(2_000);
      return false;
    },
    { timeout: 120_000 }
  );

  // Messages keep coming, in rooms of both kinds, while the faults change.
  let talking = true;
  // Held while a step times the search itself.
  let quiet = false;
  const talk = (async () => {
    for (let n = 0; talking; n += 1) {
      const roomId = n % 3 === 0 ? encryptedRooms[n % ENCRYPTED_ROOMS] : publicRooms[n % 24];
      // eslint-disable-next-line no-await-in-loop
      if (!quiet) await say(n % 2 ? me : friend, roomId, `beacon live ${n}`).catch(() => {});
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 700);
      });
    }
  })();
  const phases = [
    ['late and out of order', { delayMs: [300, 4_000], paths: /\/search|\/event\/|\/context\// }],
    ['refused with 429', { tooManyShare: 0.7, paths: /\/search|\/event\/|\/context\// }],
    ['502 and cut connections', { badGatewayShare: 0.4, resetShare: 0.3, paths: /\/search/ }],
    ['no answer at all', { delayMs: [30_000, 30_000], paths: /\/search/ }],
  ];

  const sampleList = async (where, root, scroll) => {
    await startSampler(p, root);
    // eslint-disable-next-line no-restricted-syntax
    for (const [name, faults] of phases) {
      proxy.faults = faults;
      // The list scrolled to its end now and then, for pages to load.
      // eslint-disable-next-line no-await-in-loop
      await scroll('end');
      // eslint-disable-next-line no-await-in-loop
      await p.waitForTimeout(PHASE_MS / 2);
      // eslint-disable-next-line no-await-in-loop
      await scroll(0);
      // eslint-disable-next-line no-await-in-loop
      await p.waitForTimeout(PHASE_MS / 2);
      // eslint-disable-next-line no-await-in-loop
      const seen = await readSampler(p);
      console.log(`${where}, ${name}: ${JSON.stringify(seen)}`);
    }
    proxy.faults = {};
    // A message deleted: its row goes, and only it.
    const ids = await p.evaluate(
      (selector) =>
        [...document.querySelector(selector).querySelectorAll('[data-testid="search-result"]')].map(
          (row) => row.getAttribute('data-event-id')
        ),
      root
    );
    // One in a room that is not encrypted, whose rows the homeserver found.
    const gone =
      sent.find(({ id, roomId }) => ids.includes(id) && publicRooms.includes(roomId)) ??
      sent.find(({ id }) => ids.includes(id));
    if (gone) {
      deletedIds.add(gone.id);
      await p.evaluate((id) => /** @type {any} */ (window).__sampler.deleted.add(id), gone.id);
      await gone.who.put(
        `/rooms/${encodeURIComponent(gone.roomId)}/redact/${encodeURIComponent(
          gone.id
        )}/r-${Date.now()}`,
        {}
      );
      await eventually(
        async () =>
          (await p
            .locator(`${root} [data-testid="search-result"][data-event-id="${gone.id}"]`)
            .count()) === 0,
        PATIENCE
      ).catch(() => {});
      check(
        (await p
          .locator(`${root} [data-testid="search-result"][data-event-id="${gone.id}"]`)
          .count()) === 0,
        `${where}: a deleted message's row goes`,
        gone.id
      );
    }
    const seen = await readSampler(p);
    await stopSampler(p);
    check(seen.vanished === 0, `${where}: no row shown disappears`, seen);
    check(seen.emptyFrames === 0, `${where}: the list never empties`, seen.emptyFrames);
    check(seen.countDrops === 0, `${where}: the count never goes down`, seen.countDropsSeen);
    check(seen.zeroCounts === 0, `${where}: the count never reads 0 after more`, seen.zeroCounts);
    return seen;
  };

  const scrollIn = (root) => (to) =>
    p.evaluate(
      ({ selector, target }) => {
        const first = document.querySelector(`${selector} [data-testid="search-result"]`);
        let scroller = first?.parentElement ?? null;
        while (
          scroller &&
          !(
            scroller.scrollHeight > scroller.clientHeight + 1 &&
            ['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)
          )
        ) {
          scroller = scroller.parentElement;
        }
        if (scroller) scroller.scrollTop = target === 'end' ? scroller.scrollHeight : target;
      },
      { selector: root, target: to }
    );

  const columnRoot = '[data-testid="search-column"]';
  await sampleList('beside the room', columnRoot, scrollIn(columnRoot));

  // The slower search never holds the list back: with the homeserver's
  // answer 5 s late, the rows of this device's index show at once (within
  // a second on the development server, which draws far slower than a build),
  // and the homeserver's, newer, go in above them without moving the row
  // on screen. Timed with no message coming meanwhile, after what the
  // steps before set going has settled.
  quiet = true;
  await p.waitForTimeout(3_000);
  proxy.faults = { delayMs: [5_000, 5_000], paths: /\/search/ };
  await p.mouse.move(5, 5);
  await bar().click();
  await bar().fill('lantern');
  await p.evaluate((vaults) => {
    const state = { first: null, kind: null };
    /** @type {any} */ (window).__lantern = state;
    const start = performance.now();
    const look = () => {
      const rows = [
        ...document.querySelectorAll('[data-testid="search-column"] [data-testid="search-result"]'),
      ].filter((row) => row.textContent?.includes('lantern'));
      if (rows.length > 0) {
        state.first = Math.round(performance.now() - start);
        state.kind = rows.some((row) =>
          vaults.includes(row.closest('[data-room-id]')?.getAttribute('data-room-id'))
        )
          ? 'index'
          : 'homeserver';
        return;
      }
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, encryptedRooms);
  await bar().press('Enter');
  await eventually(
    async () => (await p.evaluate(() => /** @type {any} */ (window).__lantern.first)) !== null,
    PATIENCE
  );
  const firstRows = await p.evaluate(() => ({ .../** @type {any} */ (window).__lantern }));
  check(
    firstRows.first <= 1_000 && firstRows.kind === 'index',
    "the index's rows show within a second while the homeserver is late",
    firstRows
  );
  const lanternRow = (kind) =>
    p.evaluate(
      ({ vaults, want }) => {
        const rows = [
          ...document.querySelectorAll(
            '[data-testid="search-column"] [data-testid="search-result"]'
          ),
        ].filter((row) => row.textContent?.includes('lantern'));
        const row = rows.find(
          (candidate) =>
            vaults.includes(candidate.closest('[data-room-id]')?.getAttribute('data-room-id')) ===
            (want === 'index')
        );
        return row
          ? {
              id: row.getAttribute('data-event-id'),
              top: Math.round(row.getBoundingClientRect().top),
            }
          : null;
      },
      { vaults: encryptedRooms, want: kind }
    );
  await p.waitForTimeout(300);
  const held = await lanternRow('index');
  await eventually(async () => (await lanternRow('homeserver')) !== null, PATIENCE).catch(() => {});
  await p.waitForTimeout(300);
  const after = await p.evaluate((id) => {
    const row = document.querySelector(
      `[data-testid="search-column"] [data-testid="search-result"][data-event-id="${id}"]`
    );
    return row ? Math.round(row.getBoundingClientRect().top) : null;
  }, held?.id);
  const late = await lanternRow('homeserver');
  check(
    held !== null && late !== null && after !== null && Math.abs(after - held.top) <= 2,
    'the late rows go in without moving the row on screen',
    { held, after, late }
  );
  proxy.faults = {};
  quiet = false;

  // A failed search says so beside the rows it keeps, and Retry reads it again.
  proxy.faults = { tooManyShare: 1, paths: /\/search/ };
  await bar().click();
  await bar().fill('beacon');
  await bar().press('Enter');
  const missing = column.getByTestId('search-some-missing');
  const said = await missing.waitFor({ timeout: 30_000 }).then(
    () => true,
    () => false
  );
  check(said, 'a refused search says some results may be missing', said);
  proxy.faults = {};
  if (said) {
    await missing.getByRole('button', { name: 'Retry' }).click();
    await missing.waitFor({ state: 'detached', timeout: 30_000 }).catch(() => {});
  }

  // A new query: the rows of the one before stay on screen until it answers.
  await startSampler(p, columnRoot);
  proxy.faults = { delayMs: [3_000, 3_000], paths: /\/search/ };
  await bar().click();
  await bar().fill('quay');
  await bar().press('Enter');
  await p.waitForTimeout(6_000);
  proxy.faults = {};
  const newQuery = await readSampler(p);
  await stopSampler(p);
  check(
    newQuery.emptyFrames === 0,
    'a new query keeps the rows before it until it answers',
    newQuery
  );
  check(newQuery.zeroCounts === 0, 'a new query does not show a count of 0 meanwhile', newQuery);

  // The full page, the same search.
  await bar().click();
  await bar().fill('beacon');
  await bar().press('Enter');
  // The new words' rows, not those of the search before, still shown.
  await column
    .locator(
      `[data-testid="search-result"][data-event-id="${
        sent.find(({ id }) => !deletedIds.has(id)).id
      }"]`
    )
    .waitFor(PATIENCE);
  await column.getByRole('button', { name: 'Open the full search' }).click();
  await column.waitFor({ state: 'detached', ...PATIENCE });
  // Only the page's list is on screen now.
  const pageRoot = 'body';
  await p.locator(`${pageRoot} [data-testid="search-result"]`).first().waitFor(PATIENCE);
  await sampleList('full page', pageRoot, scrollIn(pageRoot));

  talking = false;
  await talk;
  proxy.close();
  check(errors.length === 0, 'no page errors', errors);
};

try {
  await run();
  console.log(probe ? 'probe done' : 'search-results-stable passed');
} finally {
  await browser.close();
}
