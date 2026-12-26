// Nothing of the room list an earlier run kept (`keptStart.ts`) goes, changes
// or moves when the backend's own list takes its place: every frame of a start
// is read, with every kind of row and tile in it, the homeserver in reach and
// away. It needs what the `app` suite needs, and two accounts; see the README.
import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, goOnUnverified, png } from './support/homeserver.mjs';
import { matrixProxy } from './support/matrixProxy.mjs';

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
const inRoom = (roomId) => encodeURIComponent(roomId);
const mine = `/user/${encodeURIComponent(me.userId)}`;
const picture = (hue) => other.upload(png(96, [hue, 120, 200 - hue]));
await other.setAvatar(await picture(40));

/** A room both are in, by the other account's invitation. */
const shared = async (options) => {
  const roomId = await other.createRoom({
    preset: 'private_chat',
    invite: [me.userId],
    ...options,
  });
  await me.join(roomId);
  return roomId;
};
const mention = (roomId) =>
  other.sendEvent(roomId, 'm.room.message', {
    msgtype: 'm.text',
    body: `${me.userId}: look`,
    'm.mentions': { user_ids: [me.userId] },
  });
const names = ['mention', 'unread', 'marked', 'muted', 'favorite', 'low', 'thread', 'read', 'late'];
const made = await Promise.all(names.map((name) => shared({ name: `Row ${name}` })));
const room = Object.fromEntries(names.map((name, n) => [name, made[n]]));
room.pictured = await shared({
  name: 'Row pictured',
  initial_state: [{ type: 'm.room.avatar', state_key: '', content: { url: await picture(90) } }],
});
room.unnamed = await shared({});
room.direct = await shared({ is_direct: true });
room.encrypted = await shared({
  name: 'Row encrypted',
  initial_state: [
    { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
  ],
});
room.within = await shared({ name: 'Row within a space' });
const invitation = await other.createRoom({
  name: 'Row invited',
  preset: 'private_chat',
  invite: [me.userId],
});
const space = (name) => me.createRoom({ name, creation_content: { type: 'm.space' } });
const [harbor, garden, yard] = await Promise.all(['Harbor', 'Garden', 'Yard'].map(space));
await me.setState(harbor, 'm.space.child', room.within, { via: [me.userId.split(':')[1]] });
await me.setAccountData('m.direct', { [other.userId]: [room.direct] });
await me.setAccountData('in.cinny.spaces', {
  sidebar: [garden, { name: 'Two', id: 'folder-one', content: [harbor, yard] }],
});
await me.setAccountData('chat.dirac.pinned_rooms', { room_ids: [room.read] });
await me.put(`${mine}/rooms/${inRoom(room.favorite)}/tags/m.favourite`, { order: 0.5 });
await me.put(`${mine}/rooms/${inRoom(room.low)}/tags/m.lowpriority`, { order: 0.5 });
await me.put(`/pushrules/global/override/${inRoom(room.muted)}`, {
  conditions: [{ kind: 'event_match', key: 'room_id', pattern: room.muted }],
  actions: [],
});
await Promise.all([
  mention(room.mention),
  mention(room.within),
  mention(room.pictured),
  other.send(room.direct, 'Good morning'),
  other.send(room.unread, 'Something new'),
  other.send(room.muted, 'Something nobody is told of'),
  other.send(room.unnamed, 'In a room without a name'),
  other.send(room.favorite, 'In a favorite'),
  other.send(room.low, 'In one of low priority'),
]);
const root = await other.send(room.thread, 'The start of a thread');
await me.readUpTo(room.thread, root);
await other.sendEvent(room.thread, 'm.room.message', {
  msgtype: 'm.text',
  body: 'A reply in it',
  'm.mentions': { user_ids: [me.userId] },
  'm.relates_to': { rel_type: 'm.thread', event_id: root },
});
await me.put(`${mine}/rooms/${inRoom(room.marked)}/account_data/m.marked_unread`, {
  unread: true,
});

let away = false;
const proxy = await matrixProxy(homeserver, () =>
  away ? { status: 502, body: { errcode: 'M_UNKNOWN', error: 'away' } } : undefined
);
const browser = await launchBackendBrowser(engine);
const context = await browser.newContext({ viewport: { width: 1280, height: 1100 } });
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

/**
 * All that the list, the rail and the tab show, by what it belongs to. A
 * picture counts from when it is drawn: before, its place holds the initials.
 */
const looked = () => {
  const now = {};
  const drawn = (part) =>
    [...part.querySelectorAll('img')].some((image) => image.complete && image.naturalWidth > 0);
  const badges = (part) =>
    [...part.querySelectorAll('[data-testid="unread-badge"]')].map(
      (badge) => `${badge.dataset.count ?? ''}/${badge.dataset.highlight}`
    );
  const tell = (part) => ({
    says: part.getAttribute('aria-label') ?? '',
    // Not the initials, which stand in for a picture until it is drawn.
    words: [...part.querySelectorAll('*')]
      .filter((word) => word.childElementCount === 0 && !word.closest('[aria-hidden]'))
      .map((word) => word.textContent)
      .join('|'),
    icons: part.querySelectorAll('svg').length,
    lit: part.dataset.highlight,
    badges: badges(part),
    at: Math.round(part.getBoundingClientRect().top),
    left: Math.round(part.getBoundingClientRect().left),
  });
  document.querySelectorAll('[data-room-id]').forEach((row) => {
    now[`row ${row.dataset.roomId}`] = { ...tell(row), picture: drawn(row) };
  });
  document.querySelectorAll('button[data-id]').forEach((tile) => {
    now[`tile ${tile.dataset.id}`] = { ...tell(tile), picture: drawn(tile) };
  });
  document
    .querySelectorAll('[data-testid="home-tab"], [data-testid="account-home"], nav a, nav button')
    .forEach((part, n) => {
      if (part.dataset.id || part.closest('[data-room-id]')) return;
      now[`part ${part.dataset.testid ?? part.getAttribute('aria-label') ?? n}`] = tell(part);
    });
  now.tab = {
    title: document.title,
    icon: document.querySelector('#favicon')?.dataset.state ?? '',
  };
  return now;
};
/** Notes what each frame shows, once it shows rows. */
const film = `(() => {
  const look = ${looked};
  const frames = [];
  let last;
  window.keptFilm = frames;
  const next = () => {
    if (document.querySelector('[data-room-id]')) {
      const now = look();
      const text = JSON.stringify(now);
      if (text !== last) frames.push({ at: Math.round(performance.now()), now });
      last = text;
    }
    requestAnimationFrame(next);
  };
  next();
})()`;
const errors = [];
const open = async (path = '/home/') => {
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await goOnUnverified(page);
  await page.addInitScript({ content: film });
  // Off the rows: one under the pointer shows its options.
  await page.mouse.move(1270, 1090);
  await page.goto(`${base}/#${path}`);
  return page;
};
const row = (page, roomId) => page.locator(`[data-room-id="${roomId}"]`).first();
const shows = (page) => page.evaluate(looked);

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

/** What differs between two looks, as lines to read. */
const differences = (before, after) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) return [];
    if (!before[key] || !after[key]) return [`${key}: ${after[key] ? 'came' : 'went'}`];
    return Object.keys({ ...before[key], ...after[key] }).flatMap((part) => {
      const [was, is] = [before[key][part], after[key][part]].map((one) => JSON.stringify(one));
      return was === is ? [] : [`${key}: ${part} ${was} -> ${is}`];
    });
  });
const label = (line) =>
  Object.entries({ ...room, invitation, harbor, garden, yard }).reduce(
    (text, [name, id]) => text.replaceAll(id, name),
    line
  );
const problems = [];
/** Starts the page over what `page` showed, and reads every frame of it. */
const startOver = async (page, how, known) => {
  await page.close();
  await hold();
  const next = await open();
  await row(next, room.read).waitFor(patience);
  await pause(1_500);
  await letGo();
  await next.waitForFunction(
    () => !document.querySelector('[data-testid="backend-start-wait"]'),
    undefined,
    patience
  );
  await pause(7_000);
  const frames = await next.evaluate(() => Reflect.get(window, 'keptFilm'));
  // Pictures are drawn one after the other as the page opens: a frame with
  // fewer is no fault, one that loses a picture it had is.
  const settled = frames.find(
    ({ now }) => JSON.stringify(Object.keys(now)) === JSON.stringify(Object.keys(known))
  );
  if (!settled) problems.push(`${how}: the list as it was never showed`);
  const from = frames.indexOf(settled ?? frames[0]);
  const drawnOnly = (line) => /: picture false -> true$/.test(line);
  let before = known;
  frames.slice(from).forEach(({ at, now }, n) => {
    const lines = differences(before, now).filter((line) =>
      // Against what showed before the start only what the record holds counts.
      n === 0 ? !/: picture /.test(line) : !drawnOnly(line)
    );
    lines.forEach((line) => problems.push(`${how}, ${at} ms: ${label(line)}`));
    before = now;
  });
  console.log(`${how}: ${frames.length} different frames, ${problems.length} problems so far`);
  return next;
};

try {
  let page = await open('/login/');
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user, patience);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await row(page, room.mention).locator('[data-testid="unread-badge"]').waitFor(patience);
  const badged = [room.mention, room.direct, room.pictured, room.thread];
  await eventually(async () => {
    const seen = await shows(page);
    return badged.every((roomId) => seen[`row ${roomId}`]?.badges.length === 1);
  }, patience);
  // Whole, counted and kept.
  await pause(12_000);
  await page.mouse.move(1270, 1090);
  let known = await shows(page);
  assert.ok(Object.keys(known).length > 15, 'the list holds its rows and tiles');
  assert.ok(known[`tile ${harbor}`] || known[`tile folder-one`] || known[`tile ${garden}`]);

  for (const how of ['in reach', 'in reach again', 'away', 'away again']) {
    away = how.startsWith('away');
    // eslint-disable-next-line no-await-in-loop
    page = await startOver(page, how, known);
  }

  // A count that changed is in the record a few seconds later, and one read
  // here too; then away, so that nothing but the record and the stores tells.
  away = false;
  await page.reload();
  await row(page, room.late).waitFor(patience);
  await mention(room.late);
  await row(page, room.late).locator('[data-testid="unread-badge"]').waitFor(patience);
  await row(page, room.mention).click();
  await row(page, room.mention)
    .locator('[data-testid="unread-badge"]')
    .waitFor({ state: 'detached', ...patience });
  await page.goto(`${base}/#/home/`);
  await page.mouse.move(1270, 1090);
  await pause(6_000);
  known = await shows(page);
  away = true;
  page = await startOver(page, 'away, after a new count and a read', known);

  problems.forEach((line) => console.log(line));
  assert.deepEqual(problems, []);
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
  await proxy.close?.();
}
