// Message search beside the room, on web and desktop: the room header's
// search bar at the top of the member column, the results in a column beside
// the timeline (never over it), one list for a whole space from both
// searches (this device's index for an encrypted room, the homeserver for
// the others), rows that follow deletions and edits while the column is
// open, results opened in the timeline with the column kept, Back, a visit
// elsewhere and a reload, a window too narrow for the column, and a phone,
// which keeps the full-page search. It needs what the `search` suite needs;
// see the README.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import {
  continueForNow,
  device,
  eventually,
  goOnUnverified,
  keepLinkPreviewsOff,
  png,
  waitForLinkPreviewsOff,
} from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };
/** What every filter is called, in the bar's menu and in the Filters window alike. */
const FILTER_NAMES = [
  'Every room',
  'From a person',
  'Mentions a person',
  'Mentions you',
  'Mentions @room',
  'Has a picture, file, link…',
  'Links to a site',
  'Reactions',
  'In rooms',
  'After a date',
  'Before a date',
];
/** Messages in the room that are not encrypted, before the account signs in. */
const EARLY = 40;
/** Messages in each room, one after the other, once the account is signed in. */
const LATE = 5;

const errors = [];
const steps = [];
/** @type {import('playwright-core').Page | undefined} */
let page;
const step = (what, seen) => {
  steps.push(what);
  console.log(`ok ${what}${seen ? ` ${JSON.stringify(seen)}` : ''}`);
};

const appConfig = {
  defaultHomeserver: 0,
  homeserverList: [homeserver],
  allowCustomHomeservers: false,
  hashRouter: { enabled: true, basename: '/' },
};

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  await me.setAccountData('m.direct', {});
  const space = await me.createRoom({
    name: 'Harbor',
    preset: 'public_chat',
    creation_content: { type: 'm.space' },
  });
  await friend.join(space);
  const deck = await me.createRoom({ name: 'Deck', preset: 'public_chat' });
  await friend.join(deck);
  const cabin = await me.createRoom({
    name: 'Cabin',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  await me.invite(cabin, friend.userId);
  await friend.join(cabin);
  await me.setState(space, 'm.space.child', deck, { via: [me.server] });
  await me.setState(space, 'm.space.child', cabin, { via: [me.server] });
  const early = [];
  for (let i = 1; i <= EARLY; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    early.push(await (i % 2 ? me : friend).send(deck, `lantern on deck at bell ${i}`));
  }

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.route('**/config.json', (route) => route.fulfill({ json: appConfig }));
  page = await context.newPage();
  const p = page;
  await keepLinkPreviewsOff(p);
  await goOnUnverified(p);
  p.on('pageerror', (error) => errors.push(error.message));
  await p.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await p.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await p.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await p.getByRole('button', { name: 'Sign In', exact: true }).click();
  await p.locator(`[data-id="${space}"]`).first().waitFor(PATIENCE);
  await p
    .getByTestId('verify-later')
    .waitFor({ timeout: 20_000 })
    .then(() => continueForNow(p, PATIENCE))
    .catch(() => {});

  // Sent while the account is signed in, so that this device indexes the
  // encrypted room's as they arrive: one room, then the other.
  const late = [];
  for (let i = 1; i <= LATE; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    late.push({ id: await friend.send(deck, `lantern deck late ${i}`), room: deck });
    // eslint-disable-next-line no-await-in-loop
    late.push({ id: await friend.send(cabin, `lantern cabin late ${i}`), room: cabin });
  }

  await p.locator(`[data-id="${space}"]`).first().click();
  await p.locator(`[data-room-id="${deck}"]`).first().click();
  await p.getByTestId('room-title').getByText('Deck', { exact: true }).waitFor(PATIENCE);

  // The member column, open: it starts below the room's header, which runs
  // across above it with the search bar at its right end; the column shows
  // the member count with its magnifier and no title of its own.
  const membersButton = p.getByRole('button', { name: 'Members', exact: true });
  const drawer = p.getByTestId('members-drawer');
  if ((await drawer.count()) === 0) await membersButton.click();
  await drawer.waitFor(PATIENCE);
  await drawer.getByText('2 Members', { exact: true }).waitFor(PATIENCE);
  assert.equal(await drawer.getByRole('button', { name: 'Close members' }).count(), 0);
  assert.equal(await drawer.getByTestId('header-search-bar').count(), 0);
  assert.equal(await p.getByRole('button', { name: 'Search in this room' }).count(), 0);
  const headerAcross = async (columnId) =>
    p.evaluate((id) => {
      const field = document.querySelector('[data-testid="header-search-bar"]');
      const header = field?.closest('header');
      const column = document.querySelector(`[data-testid="${id}"]`);
      if (!header || !column) return 'missing';
      const h = header.getBoundingClientRect();
      const c = column.getBoundingClientRect();
      const f = field.getBoundingClientRect();
      if (column.contains(field)) return 'field in the column';
      if (h.right < c.right - 1 || h.left > c.left) return 'header not across the column';
      if (c.top < h.bottom - 1) return 'column not below the header';
      if (f.left < c.left) return 'field not above the column';
      return 'ok';
    }, columnId);
  assert.equal(await headerAcross('members-drawer'), 'ok');
  step('bar in the header across the member column');

  const bar = () => p.getByRole('textbox', { name: 'Search messages' }).first();
  const column = p.getByTestId('search-column');
  const row = (id) => column.locator(`[data-testid="search-result"][data-event-id="${id}"]`);
  const rowIds = () =>
    column
      .locator('[data-testid="search-result"]')
      .evaluateAll((rows) => rows.map((element) => element.getAttribute('data-event-id')));
  const rowTop = (id) =>
    p.evaluate((eventId) => {
      const element = document.querySelector(
        `[data-testid="search-column"] [data-testid="search-result"][data-event-id="${eventId}"]`
      );
      return element ? Math.round(element.getBoundingClientRect().top) : null;
    }, id);
  /** The row's place on screen, once it holds still. */
  const stillTop = async (id) => {
    let last = await rowTop(id);
    for (let still = 0, i = 0; still < 3 && i < 25; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await p.waitForTimeout(200);
      // eslint-disable-next-line no-await-in-loop
      const now = await rowTop(id);
      still = now === last ? still + 1 : 0;
      last = now;
    }
    return last;
  };
  const scrollColumn = (to) =>
    p.evaluate((target) => {
      const first = document.querySelector(
        '[data-testid="search-column"] [data-testid="search-result"]'
      );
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
    }, to);

  // Focus opens the main filters; Enter searches the whole space.
  await bar().click();
  await p.getByTestId('header-search-filters').waitFor(PATIENCE);
  await p.getByTestId('header-search-filters').getByText('All of Harbor').waitFor(PATIENCE);
  await bar().fill('lantern');
  await bar().press('Enter');
  await column.waitFor(PATIENCE);
  await drawer.waitFor({ state: 'detached', ...PATIENCE });
  assert.equal(await headerAcross('search-column'), 'ok');
  // The homeserver indexes what was just sent in a moment, and this device's
  // index takes the encrypted room's as they come: asked again until both show.
  const lastLate = late.at(-1).id;
  const lastDeck = late.at(-2).id;
  await eventually(
    async () => {
      if ((await row(lastLate).count()) > 0 && (await row(lastDeck).count()) > 0) return true;
      await bar().click();
      await bar().press('Enter');
      await p.waitForTimeout(2_000);
      return false;
    },
    { timeout: 120_000 }
  );
  step('one list from both searches');

  // The block above the rows ends where the search bar does, 12px from the
  // column's right edge as it starts 12px from its left.
  const edges = await p.evaluate(() => {
    const right = (selector) => document.querySelector(selector)?.getBoundingClientRect().right;
    const col = document.querySelector('[data-testid="search-column"]').getBoundingClientRect();
    return {
      gutter: Math.round(col.right - right('[data-testid="room-header-search"]')),
      controls: Math.round(
        right('[data-testid="room-header-search"]') - right('[data-testid="search-result"]')
      ),
      close: Math.round(
        right('[data-testid="room-header-search"]') - right('[aria-label="Close the search"] svg')
      ),
    };
  });
  // The room kept for the scroll bar can be up to 2px wider than that margin.
  assert.equal(edges.gutter, 12, `right edges: ${JSON.stringify(edges)}`);
  assert.ok(edges.controls >= 0 && edges.controls <= 2, `right edges: ${JSON.stringify(edges)}`);
  assert.ok(edges.close >= 0 && edges.close <= 4, `close glyph at the edge: ${edges.close}`);
  step('the results end under the search bar');

  // Newest first across the two rooms, as they were sent.
  const order = (await rowIds()).filter((id) => late.some((m) => m.id === id));
  assert.deepEqual(
    order,
    late
      .map((m) => m.id)
      .reverse()
      .filter((id) => order.includes(id)),
    'rows of both rooms newest first'
  );
  assert.ok(order.length >= 8, `rows of both rooms: ${order.length}`);

  // Beside the timeline, never over it: the composer and every message end
  // where the column starts.
  const sides = await p.evaluate(() => {
    const columnBox = document
      .querySelector('[data-testid="search-column"]')
      .getBoundingClientRect();
    const composer = document.querySelector('[data-editable-name="RoomInput"]');
    const messages = [...document.querySelectorAll('[data-message-id]')].map(
      (element) => element.getBoundingClientRect().right
    );
    return {
      column: Math.round(columnBox.left),
      width: Math.round(columnBox.width),
      composer: composer ? Math.round(composer.getBoundingClientRect().right) : null,
      messages: Math.round(Math.max(...messages)),
      overflow: document.documentElement.scrollWidth > window.innerWidth,
    };
  });
  assert.ok(sides.composer !== null && sides.composer <= sides.column, JSON.stringify(sides));
  assert.ok(sides.messages <= sides.column, JSON.stringify(sides));
  assert.ok(sides.width >= 300 && sides.width <= 420, JSON.stringify(sides));
  assert.ok(!sides.overflow, JSON.stringify(sides));
  step('column beside the timeline', sides);

  // While the column is open: a message deleted goes from it, one edited
  // shows its new words, in either room.
  const redact = (who, roomId, eventId) =>
    who.put(
      `/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(eventId)}/r-${Date.now()}`,
      { reason: 'not needed' }
    );
  const edit = (who, roomId, eventId, body) =>
    who.sendEvent(roomId, 'm.room.message', {
      msgtype: 'm.text',
      body: `* ${body}`,
      'm.new_content': { msgtype: 'm.text', body },
      'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
    });
  const goneDeck = late[0].id;
  const goneCabin = late[1].id;
  await row(goneDeck).waitFor(PATIENCE);
  await row(goneCabin).waitFor(PATIENCE);
  await redact(friend, deck, goneDeck);
  await row(goneDeck).waitFor({ state: 'detached', ...PATIENCE });
  step('deleted in the room that is not encrypted: gone');
  await redact(friend, cabin, goneCabin);
  await row(goneCabin).waitFor({ state: 'detached', ...PATIENCE });
  step('deleted in the encrypted room: gone');
  const editedDeck = late[2].id;
  await edit(friend, deck, editedDeck, 'lantern deck relit');
  await eventually(
    async () =>
      (await column
        .locator('[data-testid="search-result"]', { hasText: 'lantern deck relit' })
        .count()) > 0 &&
      (await column.getByText('lantern deck late 2', { exact: true }).count()) === 0,
    PATIENCE
  );
  step('edited in the room that is not encrypted: new words');
  const editedCabin = late[3].id;
  await edit(friend, cabin, editedCabin, 'lantern cabin relit');
  await eventually(
    async () =>
      (await column
        .locator('[data-testid="search-result"]', { hasText: 'lantern cabin relit' })
        .count()) > 0 &&
      (await column.getByText('lantern cabin late 2', { exact: true }).count()) === 0,
    PATIENCE
  );
  step('edited in the encrypted room: new words');

  // An older row, further down the list: pages load as it is scrolled.
  const far = early[5];
  await eventually(async () => {
    if ((await row(far).count()) > 0) return true;
    await scrollColumn('end');
    await p.waitForTimeout(800);
    return false;
  }, PATIENCE);
  await row(far).evaluate((element) => element.scrollIntoView({ block: 'center' }));
  const farTop = await stillTop(far);
  const openRow = (id) =>
    row(id).evaluate((element) =>
      [...element.querySelectorAll('button')]
        .find(
          (button) =>
            button.innerText.trim() === 'Open' || button.getAttribute('aria-label') === 'Open'
        )
        ?.click()
    );
  // Opened in the timeline beside it: the column stays, at its place.
  await openRow(far);
  await p.locator(`[data-message-id="${far}"]`).first().waitFor(PATIENCE);
  assert.ok((await p.evaluate(() => window.location.hash)).includes(encodeURIComponent(far)));
  await p.waitForTimeout(800);
  assert.equal(await column.count(), 1, 'the column stays');
  const farAfter = await stillTop(far);
  assert.ok(Math.abs(farAfter - farTop) < 4, `the column keeps its place: ${farTop} ${farAfter}`);
  step('result opened beside the column', { farTop, farAfter });

  // A result in the other room opens it, the column still beside it.
  const cabinRow = late[5].id;
  await row(cabinRow).evaluate((element) => element.scrollIntoView({ block: 'center' }));
  const cabinTop = await stillTop(cabinRow);
  await openRow(cabinRow);
  await p.getByTestId('room-title').getByText('Cabin', { exact: true }).waitFor(PATIENCE);
  await p
    .getByText('Show link previews here?', { exact: true })
    .waitFor({ timeout: 5_000 })
    .then(
      () => waitForLinkPreviewsOff(p, PATIENCE),
      () => {}
    );
  await column.waitFor(PATIENCE);
  const cabinAfter = await stillTop(cabinRow);
  assert.ok(Math.abs(cabinAfter - cabinTop) < 4, `other room: ${cabinTop} ${cabinAfter}`);
  step('result in another room of the space', { cabinTop, cabinAfter });

  // Back: the room before, the column as it was.
  await p.goBack();
  await p.getByTestId('room-title').getByText('Deck', { exact: true }).waitFor(PATIENCE);
  await column.waitFor(PATIENCE);
  const backTop = await stillTop(cabinRow);
  assert.ok(Math.abs(backTop - cabinTop) < 4, `Back: ${cabinTop} ${backTop}`);
  step('Back keeps the column', { cabinTop, backTop });

  // Away to another page and back: shown from memory, at its place, with its
  // rows in every frame.
  const state = () =>
    p.evaluate(() => {
      const first = document.querySelector(
        '[data-testid="search-column"] [data-testid="search-result"]'
      );
      let scroller = first?.parentElement ?? null;
      while (scroller && !['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)) {
        scroller = scroller.parentElement;
      }
      return {
        scrollTop: Math.round(scroller?.scrollTop ?? -1),
        height: scroller?.scrollHeight,
        url: window.location.hash,
        text: document.querySelector('[data-testid="search-column"]')?.innerText.slice(0, 300),
      };
    });
  const before = { ids: await rowIds(), top: await stillTop(cabinRow), ...(await state()) };
  await p.evaluate(() => {
    window.location.hash = '#/home/';
  });
  await column.waitFor({ state: 'detached', ...PATIENCE });
  await p.evaluate(() => {
    const frames = [];
    const w = /** @type {any} */ (window);
    w.besideFrames = frames;
    const sample = () => {
      if (w.besideFramesStop) return;
      const shown = document.querySelector('[data-testid="search-column"]');
      if (shown) {
        const rows = shown.querySelectorAll('[data-testid="search-result"]');
        let scroller = rows[0]?.parentElement ?? null;
        while (scroller && !['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)) {
          scroller = scroller.parentElement;
        }
        frames.push(rows.length);
        w.besideTops = [...(w.besideTops ?? []), Math.round(scroller?.scrollTop ?? -1)];
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await p.goBack();
  await column.waitFor(PATIENCE);
  await p.waitForTimeout(2_000);
  const frames = await p.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.besideFramesStop = true;
    return w.besideFrames;
  });
  const after = { ids: await rowIds(), top: await stillTop(cabinRow), ...(await state()) };
  console.log(
    JSON.stringify({
      before: { top: before.top, scrollTop: before.scrollTop },
      after: { top: after.top, scrollTop: after.scrollTop },
      tops: await p.evaluate(() => /** @type {any} */ (window).besideTops),
    })
  );
  const emptyFrames = frames.filter((rows) => rows === 0).length;
  assert.equal(emptyFrames, 0, `frames without rows: ${emptyFrames} of ${frames.length}`);
  assert.ok(Math.abs(after.top - before.top) < 4, `place: ${before.top} ${after.top}`);
  assert.deepEqual(after.ids.slice(0, before.ids.length), before.ids, 'same rows');
  step('away and back: from memory', { frames: frames.length, top: after.top });

  // A reload: the search comes back from the address, on its row.
  await row(far).evaluate((element) => element.scrollIntoView({ block: 'start' }));
  await p.waitForTimeout(1_500);
  const topBefore = await p.evaluate(() => {
    const scroller = document.querySelector('[data-testid="search-column"]');
    const top = scroller.getBoundingClientRect().top + 60;
    return [...scroller.querySelectorAll('[data-testid="search-result"]')]
      .find((element) => element.getBoundingClientRect().bottom > top)
      ?.getAttribute('data-event-id');
  });
  const url = await p.evaluate(() => window.location.hash);
  assert.ok(url.includes('at='), url);
  await p.reload();
  await column.waitFor(PATIENCE);
  await eventually(async () => {
    const top = await rowTop(topBefore);
    return top !== null && top > 0 && top < 400;
  }, PATIENCE).catch(async () => {
    throw new Error(`after the reload ${topBefore} is at ${await rowTop(topBefore)}`);
  });
  step('reload: same search, same row', { topBefore });

  // The same words again are a new search: what was written since is found,
  // by the homeserver and by this device's index, and so it is after the
  // search was closed.
  const ask = async (words) => {
    await bar().click();
    await bar().fill(words);
    await bar().press('Enter');
    await column.waitFor(PATIENCE);
  };
  /** Asked again a few times at most: both searches index a moment later. */
  const findsAgain = async (ids, first = async () => undefined) => {
    let seen = [];
    await eventually(
      async () => {
        await first();
        await ask('compass');
        await p.waitForTimeout(2_000);
        seen = await rowIds();
        return ids.every((id) => seen.includes(id));
      },
      { timeout: 60_000, every: 1_000 }
    ).catch(() => {
      throw new Error(`asked again: ${JSON.stringify(seen)} without all of ${ids}`);
    });
  };
  const compass = async (word) => [
    await friend.send(deck, `compass ${word} deck`),
    await friend.send(cabin, `compass ${word} cabin`),
  ];
  const firstCompass = await compass('one');
  await findsAgain(firstCompass);
  const secondCompass = await compass('two');
  await findsAgain([...firstCompass, ...secondCompass]);
  const thirdCompass = await compass('three');
  await findsAgain([...firstCompass, ...secondCompass, ...thirdCompass], async () => {
    await column.getByRole('button', { name: 'Close the search' }).first().click();
    await column.waitFor({ state: 'detached', ...PATIENCE });
  });
  step('the same words again find what is new');

  // Every filter of the full-page search, beside the room too, over the
  // whole list: in the space (both searches), in the room that is not
  // encrypted (the homeserver's search, held to the filters here) and in
  // the encrypted one (this device's index).
  const picture = await friend.upload(png(16, [40, 120, 200]));
  const tags = { [deck]: 'deck', [cabin]: 'cabin' };
  /** Per room, the messages each filter finds: one of each kind. */
  const beacons = {};
  const beaconRooms = [deck, cabin];
  for (let index1 = 0; index1 < beaconRooms.length; index1 += 1) {
    const roomId = beaconRooms[index1];
    const tag = tags[roomId];
    const b = {};
    /* eslint-disable no-await-in-loop */
    b.plain = await me.send(roomId, `beacon plain ${tag}`);
    b.link = await friend.send(roomId, `beacon chart https://charts.example.org/tide ${tag}`);
    b.picture = await friend.sendEvent(roomId, 'm.room.message', {
      msgtype: 'm.image',
      body: `beacon picture ${tag}`,
      url: picture,
      info: { mimetype: 'image/png', w: 16, h: 16 },
    });
    b.file = await friend.sendEvent(roomId, 'm.room.message', {
      msgtype: 'm.file',
      body: `beacon logbook ${tag}`,
      filename: 'logbook.txt',
      url: picture,
      info: { mimetype: 'text/plain' },
    });
    b.toMe = await friend.sendEvent(roomId, 'm.room.message', {
      msgtype: 'm.text',
      body: `beacon for ${me.userId} ${tag}`,
      'm.mentions': { user_ids: [me.userId] },
    });
    b.toAll = await friend.sendEvent(roomId, 'm.room.message', {
      msgtype: 'm.text',
      body: `beacon all hands @room ${tag}`,
      'm.mentions': { room: true },
    });
    await friend.sendEvent(roomId, 'm.reaction', {
      'm.relates_to': { rel_type: 'm.annotation', event_id: b.plain, key: '🔥' },
    });
    /* eslint-enable no-await-in-loop */
    beacons[roomId] = b;
  }
  const times = {};
  for (let index2 = 0; index2 < beaconRooms.length; index2 += 1) {
    const roomId = beaconRooms[index2];
    // eslint-disable-next-line no-await-in-loop
    (await me.latest(roomId, 30)).forEach((event) => {
      times[event.event_id] = event.origin_server_ts;
    });
  }
  const all = (roomIds, kinds) =>
    roomIds.flatMap((roomId) => kinds.map((kind) => beacons[roomId][kind]));
  const KINDS = ['plain', 'link', 'picture', 'file', 'toMe', 'toAll'];
  const afterTime = times[beacons[deck].picture];
  const beforeTime = times[beacons[cabin].link];
  const byTime = (test) => (roomIds) => all(roomIds, KINDS).filter((id) => test(times[id]));
  const fire = JSON.stringify([
    { reactions: [{ canonicalKey: 'u:🔥', reactionKind: 'unicode', reactionUnicode: '🔥' }] },
  ]);
  /**
   * Each filter, as the address holds it, and what it finds in the rooms given.
   * @type {Array<[string, Record<string, string>, (rooms: string[]) => string[]]>}
   */
  const FILTERS = [
    ['from a person', { senders: friend.userId }, (r) => all(r, KINDS.slice(1))],
    ['mentions a person', { mentions: me.userId }, (r) => all(r, ['toMe'])],
    ['mentions you', { mentionedUser: 'true' }, (r) => all(r, ['toMe'])],
    ['mentions @room', { mentionedRoom: 'true' }, (r) => all(r, ['toAll'])],
    ['has a picture', { has: 'image' }, (r) => all(r, ['picture'])],
    ['has a file', { has: 'file' }, (r) => all(r, ['file'])],
    ['has a link', { has: 'url' }, (r) => all(r, ['link'])],
    ['links to a site', { domains: 'charts.example.org' }, (r) => all(r, ['link'])],
    ['reactions', { reactions: fire }, (r) => all(r, ['plain'])],
    ['after a date', { afterTs: String(afterTime) }, byTime((ts) => ts >= afterTime)],
    ['before a date', { beforeTs: String(beforeTime) }, byTime((ts) => ts <= beforeTime)],
  ];
  const everyBeacon = all([deck, cabin], KINDS);
  const roomPath = async () => (await p.evaluate(() => window.location.hash)).split('?')[0];
  const searchFor = async (query) => {
    const path = await roomPath();
    const next = new URLSearchParams({
      search: '1',
      mode: 'unencrypted',
      term: 'beacon',
      ...query,
    });
    await p.evaluate((hash) => {
      window.location.hash = hash;
    }, `${path}?${next.toString()}`);
  };
  const shownBeacons = async () => (await rowIds()).filter((id) => everyBeacon.includes(id)).sort();
  /** The rows the list settles on: asked again while the homeserver indexes what is new. */
  const expectRows = async (what, expected) => {
    const want = [...expected].sort();
    let seen = [];
    let misses = 0;
    await eventually(
      async () => {
        await column.waitFor(PATIENCE);
        // Rows still loading further down: the list is scrolled to its end.
        await scrollColumn('end');
        seen = await shownBeacons();
        if (JSON.stringify(seen) === JSON.stringify(want)) return true;
        // Once its first answer had the time to come, Enter on the same
        // search: both searches read anew.
        misses += 1;
        if (misses > 1) {
          await bar().click();
          await bar().press('Enter');
        }
        await p.waitForTimeout(1_500);
        return false;
      },
      { timeout: 90_000, every: 500 }
    ).catch(() => {
      throw new Error(`${what}: ${JSON.stringify(seen)} instead of ${JSON.stringify(want)}`);
    });
  };
  /** @type {Array<[string, Record<string, string>, string[]]>} */
  const SCOPES = [
    ['whole space', {}, [deck, cabin]],
    ['room not encrypted', { rooms: deck }, [deck]],
    ['encrypted room', { rooms: cabin }, [cabin]],
  ];
  await searchFor({});
  await expectRows('every beacon', everyBeacon);
  for (let index3 = 0; index3 < SCOPES.length; index3 += 1) {
    const [scopeName, scopeQuery, scopeRooms] = SCOPES[index3];
    for (let index4 = 0; index4 < FILTERS.length; index4 += 1) {
      const [filterName, filterQuery, finds] = FILTERS[index4];
      const query = { ...scopeQuery, ...filterQuery };
      // eslint-disable-next-line no-await-in-loop
      await searchFor(query);
      // eslint-disable-next-line no-await-in-loop
      await expectRows(`${filterName} in the ${scopeName}`, finds(scopeRooms));
    }
    step(`every filter in the ${scopeName}`);
  }
  // Rooms picked, and every room: as the full page offers them.
  await searchFor({ rooms: cabin, senders: friend.userId });
  await expectRows('rooms picked', all([cabin], KINDS.slice(1)));
  await searchFor({ global: 'true', has: 'image' });
  await expectRows('every room', all([deck, cabin], ['picture']));
  step('rooms picked and every room');

  // The order: oldest first in the encrypted room; over the whole space the
  // homeserver cannot, and the list says what it left out; by relevance.
  await searchFor({ rooms: cabin, order: 'oldest' });
  await expectRows('oldest first', all([cabin], KINDS));
  const oldest = (await rowIds()).filter((id) => everyBeacon.includes(id));
  assert.deepEqual(oldest, all([cabin], KINDS), 'oldest first, in the order sent');
  await searchFor({ order: 'oldest' });
  await expectRows('oldest first, whole space', all([cabin], KINDS));
  await column.getByTestId('side-search-left-out').waitFor(PATIENCE);
  assert.match(await column.getByTestId('side-search-left-out').innerText(), /Oldest first/);
  await searchFor({ order: 'rank' });
  await expectRows('by relevance', everyBeacon);
  step('oldest first and by relevance');

  // A filter with no words: the index searches it; the homeserver cannot,
  // and the list says so.
  await searchFor({ term: '', has: 'image' });
  await expectRows('no words', all([cabin], ['picture']));
  assert.match(await column.getByTestId('side-search-left-out').innerText(), /Add a search term/);
  step('filters without words');

  // The column's controls in every scope: Filters with its count, and the
  // order; Filters opens every filter.
  for (let index5 = 0; index5 < SCOPES.length; index5 += 1) {
    const [scopeName, scopeQuery] = SCOPES[index5];
    // eslint-disable-next-line no-await-in-loop
    await searchFor({ ...scopeQuery, has: 'url' });
    const controls = column.getByTestId('side-search-controls');
    // eslint-disable-next-line no-await-in-loop
    await controls.getByRole('button', { name: /Filters/ }).waitFor(PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    await controls.getByText('Newest', { exact: true }).waitFor(PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    const label = await controls.getByRole('button', { name: /Filters/ }).innerText();
    assert.match(label, /\d/, `${scopeName}: the count of filters on the button`);
  }
  await column
    .getByTestId('side-search-controls')
    .getByRole('button', { name: /Filters/ })
    .click();
  const modal = p.getByTestId('side-search-filters');
  await modal.waitFor(PATIENCE);
  // One name for one filter: the window calls each filter as the bar's
  // menu does, and leaves the order to its button above the rows.
  await Promise.all(
    FILTER_NAMES.map((name) => modal.getByText(name, { exact: true }).first().waitFor(PATIENCE))
  );
  assert.equal(await modal.getByText('Newest', { exact: true }).count(), 0, 'one order button');
  // The space as the bar's menu calls it.
  await modal.getByText('All of Harbor', { exact: true }).waitFor(PATIENCE);
  await modal.getByText('Mentions you', { exact: true }).click();
  await eventually(async () =>
    (await p.evaluate(() => window.location.hash)).includes('mentionedUser=true')
  );
  await modal.getByRole('button', { name: 'Done' }).click();
  await modal.waitFor({ state: 'detached', ...PATIENCE });
  step('Filters and the order above the rows, in every scope');

  // The bar's menu lists every filter, none of them for encrypted rooms
  // only; one picked there is a chip in the bar and filters the results.
  await searchFor({});
  await expectRows('every beacon again', everyBeacon);
  await bar().click();
  const menu = p.getByTestId('header-search-filters');
  await menu.waitFor(PATIENCE);
  await Promise.all(
    [...FILTER_NAMES, 'Newest', 'Oldest', 'Relevance', 'All filters…'].map((name) =>
      menu.getByText(name, { exact: true }).waitFor(PATIENCE)
    )
  );
  assert.equal(
    await menu.getByText(/Only encrypted rooms|only searches encrypted rooms/).count(),
    0
  );
  // The menu gets its people ready a moment after it opens, sooner than a
  // person gets to them.
  await p.waitForTimeout(1_000);
  await menu.getByText('From a person', { exact: true }).click();
  const picker = p.getByTestId('search-pick');
  await picker.waitFor(PATIENCE);
  const friendRow = picker.locator(`[data-pick-row="${friend.userId}"]`);
  // Whoever wrote is among those active lately, also of the room that is not
  // indexed.
  await picker
    .getByRole('group', { name: 'Recently active' })
    .locator(`[data-pick-row="${friend.userId}"]`)
    .waitFor(PATIENCE);
  await picker.locator('input').fill(friend.userId);
  await friendRow.click();
  await picker.locator('[aria-checked="true"]').waitFor(PATIENCE);
  await p.keyboard.press('Escape');
  await picker.waitFor({ state: 'detached', ...PATIENCE });
  await p
    .getByTestId('header-search-bar')
    .getByText(/^from: /)
    .waitFor(PATIENCE);
  await expectRows('from a person, from the menu', all([deck, cabin], KINDS.slice(1)));
  step('menu: every filter, a chip in the bar');

  // Many filters as chips and long words typed: the bar stays inside its
  // header, and what is typed keeps room to be read beside the chips.
  await searchFor({
    senders: friend.userId,
    mentionedUser: 'true',
    has: 'image,url',
    domains: 'example.org',
  });
  await column.waitFor(PATIENCE);
  await p
    .getByTestId('header-search-bar')
    .getByText(/^\+\d+$/)
    .waitFor(PATIENCE);
  await bar().click();
  await bar().fill('beacon lantern harbor signal');
  const measureBar = () =>
    bar().evaluate((field) => {
      const barElement = field.closest('[data-testid="header-search-bar"]');
      const barBox = barElement.getBoundingClientRect();
      const fieldBox = field.getBoundingClientRect();
      const clear = barElement.querySelector('button[aria-label="Clear"]').getBoundingClientRect();
      return {
        field: Math.round(fieldBox.width),
        barInWindow: barBox.right <= window.innerWidth + 0.5,
        fieldInBar: fieldBox.right <= barBox.right + 0.5,
        clearInBar: clear.right <= barBox.right + 0.5,
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
        // A chip is whole, its label readable (at least eight characters or
        // all of it), or not shown at all.
        chips: [...barElement.querySelectorAll('[data-search-chip]')].map((chip) => {
          const box = chip.getBoundingClientRect();
          const holder = chip.parentElement.getBoundingClientRect();
          const label = chip.querySelector('p, span') ?? chip;
          return {
            whole: box.left >= holder.left - 0.5 && box.right <= holder.right + 0.5,
            label: Math.round(label.clientWidth),
            needs: Math.min(label.scrollWidth, 56),
          };
        }),
      };
    });
  const assertFits = (fit) => {
    assert.ok(fit.field >= 96, `typed text has ${fit.field}px`);
    assert.ok(
      fit.barInWindow && fit.fieldInBar && fit.clearInBar && !fit.overflowX,
      JSON.stringify(fit)
    );
    assert.ok(
      fit.chips.every((chip) => chip.whole && chip.label >= chip.needs),
      `chips cut: ${JSON.stringify(fit.chips)}`
    );
  };
  const fit = await measureBar();
  assertFits(fit);
  // A small laptop: fewer chips, never stubs.
  const wide = p.viewportSize();
  await p.setViewportSize({ width: 1024, height: 600 });
  await eventually(
    async () => {
      try {
        assertFits(await measureBar());
        return true;
      } catch {
        return false;
      }
    },
    { timeout: 5_000 }
  ).catch(async () => assertFits(await measureBar()));
  const small = await measureBar();
  await p.setViewportSize(wide);
  await bar().press('Escape');
  step('many chips: the typed text and Clear stay in sight, chips whole', { fit, small });

  // Closed: the member column is back.
  await column.getByRole('button', { name: 'Close the search' }).first().click();
  await column.waitFor({ state: 'detached', ...PATIENCE });
  await drawer.waitFor(PATIENCE);
  step('closed: members back');

  // The members button, while results show in the list's place: the list
  // comes back in theirs.
  await bar().click();
  await bar().fill('lantern');
  await bar().press('Enter');
  await column.waitFor(PATIENCE);
  assert.equal(await membersButton.getAttribute('aria-pressed'), 'false');
  await membersButton.click();
  await column.waitFor({ state: 'detached', ...PATIENCE });
  await drawer.waitFor(PATIENCE);
  step('members button: the list instead of the results');

  // The keyboard: the arrows move in the bar's menu, Enter picks, Escape
  // closes the menu first and the column second, and the focus goes back
  // to the composer.
  await bar().click();
  await bar().fill('lantern');
  await bar().press('Enter');
  await column.waitFor(PATIENCE);
  await bar().click();
  const keyMenu = p.getByTestId('header-search-filters');
  await keyMenu.waitFor(PATIENCE);
  const focusedText = () => p.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
  await p.keyboard.press('ArrowDown');
  await eventually(async () => (await focusedText()).startsWith('This room'), { timeout: 5_000 });
  await p.keyboard.press('ArrowDown');
  await eventually(async () => (await focusedText()).startsWith('All of Harbor'), {
    timeout: 5_000,
  });
  await p.keyboard.press('ArrowUp');
  await p.keyboard.press('ArrowUp');
  await eventually(async () => (await focusedText()) === 'All filters…', { timeout: 5_000 });
  // Down to "Mentions you" and Enter: picked, a chip in the bar.
  await p.keyboard.press('Home');
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await p.keyboard.press('ArrowDown');
  }
  assert.equal(await focusedText(), 'Mentions you');
  await p.keyboard.press('Enter');
  await eventually(
    async () => new URLSearchParams(p.url().split('?')[1] ?? '').get('mentionedUser') === 'true',
    {
      timeout: 10_000,
    }
  );
  await p
    .getByTestId('header-search-bar')
    .getByText('mentions you', { exact: false })
    .first()
    .waitFor(PATIENCE);
  // Escape: the menu closes, the focus is back in the field, the column stays.
  await p.keyboard.press('Escape');
  await keyMenu.waitFor({ state: 'detached', ...PATIENCE });
  assert.equal(
    await p.evaluate(() => document.activeElement?.getAttribute('aria-label')),
    'Search messages'
  );
  assert.equal(await column.isVisible(), true);
  // Escape again: the column closes and the composer has the focus.
  await p.keyboard.press('Escape');
  await column.waitFor({ state: 'detached', ...PATIENCE });
  await eventually(
    async () => p.evaluate(() => !!document.activeElement?.closest('[data-room-composer]')),
    { timeout: 5_000 }
  );
  // Escape with the focus in the results closes them too.
  await bar().click();
  await bar().fill('lantern');
  await bar().press('Enter');
  await column.waitFor(PATIENCE);
  await column.getByTestId('search-result').first().waitFor(PATIENCE);
  await column.getByTestId('search-result').first().locator('button').first().focus();
  await p.keyboard.press('Escape');
  await column.waitFor({ state: 'detached', ...PATIENCE });
  await drawer.waitFor(PATIENCE);
  step('keyboard: arrows, Enter, Escape twice, focus back in the composer');

  // A space with a long name: the bar's placeholder ("Search <space>")
  // ends in an ellipsis inside the field instead of being cut mid-letter.
  const longName = 'Harbor of the Long Riverboat Refugees and Their Friends';
  await me.setState(space, 'm.room.name', '', { name: longName });
  await eventually(
    async () => ((await bar().getAttribute('placeholder')) ?? '').includes(longName),
    { timeout: 30_000 }
  );
  // The placeholder is drawn over the field (browsers drop the ellipsis of a
  // field's own placeholder while it has focus): it ends in an ellipsis
  // inside the field, unfocused and focused.
  const measurePlaceholder = () =>
    bar().evaluate((field) => {
      const drawn = field.parentElement.querySelector('span[aria-hidden]');
      if (!drawn) return { drawn: false };
      const style = getComputedStyle(drawn);
      const box = drawn.getBoundingClientRect();
      const fieldBox = field.getBoundingClientRect();
      const barBox = field.closest('[data-testid="header-search-bar"]').getBoundingClientRect();
      return {
        drawn: true,
        text: drawn.textContent,
        cut: drawn.scrollWidth > drawn.clientWidth + 1,
        overflow: style.textOverflow,
        inField: box.left >= fieldBox.left - 0.5 && box.right <= fieldBox.right + 0.5,
        inBar: box.right <= barBox.right + 0.5,
        // The field's own placeholder is not drawn beside it.
        ownHidden: getComputedStyle(field, '::placeholder').color === 'rgba(0, 0, 0, 0)',
      };
    });
  const placeholderFits = (shown) => {
    assert.ok(shown.drawn && shown.text.includes(longName), `drawn: ${JSON.stringify(shown)}`);
    assert.ok(
      shown.cut && shown.overflow === 'ellipsis',
      `ends in an ellipsis: ${JSON.stringify(shown)}`
    );
    assert.ok(shown.inField && shown.inBar, `stays in its field: ${JSON.stringify(shown)}`);
    assert.ok(shown.ownHidden, `one placeholder: ${JSON.stringify(shown)}`);
  };
  const placeholder = await measurePlaceholder();
  placeholderFits(placeholder);
  await bar().focus();
  placeholderFits(await measurePlaceholder());
  await p.keyboard.press('Escape');
  await p.keyboard.press('Escape');
  await me.setState(space, 'm.room.name', '', { name: 'Harbor' });
  await eventually(
    async () => !((await bar().getAttribute('placeholder')) ?? '').includes(longName),
    { timeout: 30_000 }
  );
  step('long space name: the placeholder ends in an ellipsis', placeholder);

  // A window too narrow for the column beside the timeline: an open column
  // steps aside and comes back as the window widens; the header's button
  // opens the full-page search there.
  await bar().click();
  await bar().fill('lantern');
  await bar().press('Enter');
  await column.waitFor(PATIENCE);
  await p.setViewportSize({ width: 900, height: 800 });
  await column.waitFor({ state: 'detached', ...PATIENCE });
  assert.ok(
    !(await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)),
    'no overflow at 900 px'
  );
  // The header's button there goes on with that search in the full page:
  // its words, scope and filters, results showing.
  const pageField = p.locator('input[name="searchInput"]');
  const pageCarries = async (what, wanted) => {
    await pageField.waitFor(PATIENCE);
    assert.equal(await pageField.inputValue(), 'lantern', `${what}: the words carried`);
    const query = new URLSearchParams(p.url().split('?')[1] ?? '');
    Object.entries(wanted).forEach(([key, value]) =>
      assert.equal(query.get(key), value, `${what}: ${key} carried`)
    );
    assert.equal(query.get('search'), null, `${what}: no column on the full page`);
    // Its results, or its answer that none match.
    await p
      .getByTestId('search-result')
      .or(p.getByTestId('search-no-results'))
      .first()
      .waitFor(PATIENCE);
    assert.equal(await p.getByRole('tab').count(), 0, `${what}: one list, no tabs`);
    await column.waitFor({ state: 'detached', ...PATIENCE });
  };
  await p.getByRole('button', { name: 'Search in this room' }).click();
  await pageCarries('stepped aside', { term: 'lantern' });
  await p.getByTestId('search-result').first().waitFor(PATIENCE);
  await p.goBack();
  await p.setViewportSize({ width: 1440, height: 900 });
  await column.waitFor(PATIENCE);
  await column.getByRole('button', { name: 'Close the search' }).first().click();
  await column.waitFor({ state: 'detached', ...PATIENCE });
  await p.setViewportSize({ width: 900, height: 800 });
  await p.getByRole('button', { name: 'Search in this room' }).click();
  await pageField.waitFor(PATIENCE);
  assert.equal(await column.count(), 0);
  step('narrow window: full-page search');

  // A laptop at 150% zoom (911 by 433 px of page): the room is too narrow
  // for the bar as for the column (both need 680 px), so the header's button
  // opens the full page, where the words typed are searched.
  await p.goBack();
  await p.setViewportSize({ width: 911, height: 433 });
  await p.getByTestId('room-title').waitFor(PATIENCE);
  assert.equal(await p.getByTestId('header-search-bar').count(), 0, 'no bar at 911 px');
  await p.getByRole('button', { name: 'Search in this room' }).click();
  await pageField.waitFor(PATIENCE);
  await pageField.fill('lantern');
  await pageField.press('Enter');
  await pageCarries('zoomed, from the button', { term: 'lantern' });
  step('zoomed laptop: the button opens the full page with its search');
  await context.close();

  // A phone keeps its full-page search, and no bar.
  const phone = await browser.newContext({
    viewport: { width: 412, height: 860 },
    isMobile: true,
    hasTouch: true,
  });
  await phone.route('**/config.json', (route) => route.fulfill({ json: appConfig }));
  page = await phone.newPage();
  const q = page;
  await keepLinkPreviewsOff(q);
  await goOnUnverified(q);
  q.on('pageerror', (error) => errors.push(error.message));
  await q.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await q.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await q.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await q.getByRole('button', { name: 'Sign In', exact: true }).click();
  await q.locator(`[data-id="${space}"]`).first().waitFor(PATIENCE);
  await q
    .getByTestId('verify-later')
    .waitFor({ timeout: 20_000 })
    .then(() => continueForNow(q, PATIENCE))
    .catch(() => {});
  await q.locator(`[data-id="${space}"]`).first().click();
  await q.locator(`[data-room-id="${deck}"]`).first().click();
  await q.getByTestId('room-title').waitFor(PATIENCE);
  assert.equal(await q.getByTestId('header-search-bar').count(), 0, 'no bar on a phone');
  await q.getByRole('button', { name: 'Search in this room' }).click();
  await q.locator('input[name="searchInput"]').waitFor(PATIENCE);
  assert.equal(await q.getByTestId('search-column').count(), 0);
  step('phone: full-page search');
  await phone.close();

  assert.deepEqual(errors, []);
};

try {
  await run().catch(async (error) => {
    const text = page ? await page.evaluate(() => document.body.innerText).catch(() => '') : '';
    if (process.env.ROOM_TEST_SCREENSHOT && page) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => {});
    }
    console.error(['URL', page?.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    throw error;
  });
  console.log(JSON.stringify({ browser: browserName, steps: steps.length, errors }));
} finally {
  await browser.close();
}
