// Samples every animation frame around account switches in one tab, against
// a test homeserver: two or three accounts signed in together, switched to
// a space at its last room, to Home, to a room, at the same address, many
// times in a row, and back with the browser's Back. No frame may show the
// loading screen, lose the rail or the content, or show one account's
// address or rooms under another. Messages and read receipts go out as the
// account on the screen. Pass `--measure` to print the frames without
// asserting them.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, keepLinkPreviewsOff, say } from './support/homeserver.mjs';

// Options also come from `tmp/account-switch.<PORT>.json` or else
// `tmp/account-switch.json` (in `web/`), for runners that pass no environment
// of their own: { "accounts", "widths", "measure" }.
const optionsFile = (name) =>
  readFile(new URL(`../tmp/${name}`, import.meta.url), 'utf8').then((text) => JSON.parse(text));
const options = await optionsFile(`account-switch.${process.env.PORT}.json`)
  .catch(() => optionsFile('account-switch.json'))
  .catch(() => ({}));
const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const allAccounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const count = Number(process.env.ACCOUNT_SWITCH_ACCOUNTS ?? options.accounts ?? 3);
if (!homeserver || allAccounts.length < count) {
  console.log(`skipped: DIRAC_TEST_HOMESERVER and ${count} DIRAC_TEST_ACCOUNTS are not set`);
  process.exit(0);
}
const accounts = allAccounts.slice(0, count);
// Writes in the shared room as someone who is signed in nowhere in the page.
const outsiderAccount = allAccounts[count];
if (!outsiderAccount) {
  console.log(`skipped: ${count + 1} DIRAC_TEST_ACCOUNTS are needed (one writes from outside)`);
  process.exit(0);
}
const widths = String(process.env.ACCOUNT_SWITCH_WIDTHS ?? options.widths ?? '1280,390')
  .split(',')
  .map(Number);
const measure = process.argv.includes('--measure') || !!options.measure;
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'chromium';
const PATIENCE = { timeout: 60_000 };
const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
const people = ['Avery', 'Morgan', 'Robin'];

/** Runs `check` until it stops throwing, or throws its last failure. */
const until = async (check, { timeout } = PATIENCE) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
  }
};

/**
 * Signs a further account in with Add Account, from the rail's tile, over
 * the open account's page; the new account opens at its Home.
 */
const addAccount = async (page, { user, password }) => {
  await page.getByTestId('add-account-tab').click(PATIENCE);
  const dialog = page.getByTestId('add-account');
  await dialog.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  await dialog.locator('input[name="usernameInput"]').fill(user);
  await dialog.locator('input[name="passwordInput"]').fill(password);
  await dialog.getByRole('button', { name: 'Login', exact: true }).click();
  await dialog.waitFor({ state: 'detached', ...PATIENCE });
  // The dialog closes a moment before the new account shows: a click on the
  // rail meanwhile is undone when it does.
  await page.waitForFunction(
    (localpart) => document.documentElement.dataset.account?.startsWith(`@${localpart}:`),
    user,
    PATIENCE
  );
};

const errors = [];
const consoleLines = [];

const fillLogin = async (page, user, password) => {
  await page.waitForURL((url) => `${url.href}/`.startsWith(loginUrl), PATIENCE);
  await page.locator('input[name="usernameInput"]').fill(user);
  await page.locator('input[name="passwordInput"]').fill(password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
};

/** Rooms for each account, each named after its owner so no two look alike. */
const seed = async () => {
  const devices = [];
  for (const [index, account] of accounts.entries()) {
    const me = await device(homeserver, account);
    const who = people[index];
    const space = await me.createRoom({
      name: `${who}'s Studio`,
      creation_content: { type: 'm.space' },
    });
    const lounge = await me.createRoom({ name: `${who}'s Lounge` });
    const garden = await me.createRoom({ name: `${who}'s Garden` });
    for (const child of [lounge, garden]) {
      await me.setState(space, 'm.space.child', child, { via: [me.server] });
      await me.setState(child, 'm.space.parent', space, { via: [me.server], canonical: true });
    }
    // The second account has many spaces, so that the rail scrolls.
    const clubs = [];
    if (index === 1) {
      for (let extra = 1; extra <= 5; extra += 1) {
        clubs.push(
          await me.createRoom({
            name: `${who}'s Club ${extra}`,
            creation_content: { type: 'm.space' },
          })
        );
      }
      // Two of them in a folder, in the order the account saved.
      await me.setAccountData('in.cinny.spaces', {
        sidebar: [space, { id: 'folder-clubs', name: 'Clubs', content: clubs.slice(0, 2) }],
      });
    }
    const notes = await me.createRoom({ name: `${who}'s Notes` });
    await me.send(lounge, `${who} says hello in the lounge`);
    await me.send(garden, `${who} waters the garden`);
    await me.send(notes, `${who} keeps notes`);
    devices.push({ me, who, space, lounge, garden, notes, clubs });
  }
  // One room every account is in, at the same address in each.
  const [first, ...others] = devices;
  const hall = await first.me.createRoom({ name: 'Shared Hall', preset: 'public_chat' });
  for (const other of others) await other.me.join(hall);
  const outsider = await device(homeserver, outsiderAccount);
  await outsider.join(hall);
  await first.me.send(hall, 'welcome to the hall');
  return { devices, hall, outsider };
};

const titlesOf = (entry) => [
  `${entry.who}'s Lounge`,
  `${entry.who}'s Garden`,
  `${entry.who}'s Notes`,
  `${entry.who}'s Studio`,
];

/**
 * Runs a switch in the page and samples every frame from just before it
 * until 300 ms after it settled. `run` is evaluated in the page and returns
 * the switch's outcome.
 */
const sampleSwitch = async (page, run, arg) => {
  return page.evaluate(
    async ({ source, input }) => {
      const frames = [];
      const began = performance.now();
      const visible = (selector) =>
        [...document.querySelectorAll(selector)].some((element) => {
          if (!element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
            return false;
          }
          const rect = element.getBoundingClientRect();
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            rect.right > 0 &&
            rect.left < innerWidth &&
            rect.bottom > 0 &&
            rect.top < innerHeight
          );
        });
      const take = () => {
        const layout = document.querySelector('[data-testid="client-layout"]');
        const rail = document.querySelector('[data-testid="client-rail"]');
        const content = rail?.nextElementSibling ?? layout?.lastElementChild;
        const shownTitle = [...document.querySelectorAll('[data-testid="room-title"]')].find(
          (element) => element.checkVisibility()
        );
        frames.push({
          t: Math.round(performance.now() - began),
          account: document.documentElement.dataset.account ?? null,
          url: document.documentElement.dataset.path ?? null,
          // What the address bar says (the router keeps the path in the
          // fragment), and whether the page can be used in this frame.
          bar: decodeURIComponent(location.hash.replace(/^#/, '')),
          usable: !document.querySelector('[data-testid="client-layout"]')?.closest('[inert]'),
          loading:
            (document.body.textContent ?? '').includes('Heating up') ||
            !!document.querySelector('[data-testid="client-restarting"]'),
          layout: !!layout,
          rail: visible('[data-testid="client-rail"] button'),
          content: (content?.textContent?.trim().length ?? 0) > 0,
          nav: visible('[data-room-id], [data-testid="space-room-list"]'),
          title: shownTitle?.textContent?.trim() ?? null,
          timeline: visible(
            '[data-message-id], [data-item-id], [data-room-intro], [data-timeline-loading], [data-testid="timeline-handoff"]:not(:empty)'
          ),
          groups: document.querySelectorAll('[data-testid="account-group"]').length,
          ...(() => {
            const box = document.querySelector('[data-testid="rail-scroll"]');
            return box
              ? {
                  railTop: Math.round(box.scrollTop),
                  keptTop: box.dataset.keptTop ?? null,
                  railMax: Math.round(box.scrollHeight - box.clientHeight),
                }
              : { railTop: null, railMax: null };
          })(),
        });
      };
      let settledAt;
      const sampling = new Promise((resolve) => {
        const next = () => {
          take();
          if (settledAt !== undefined && performance.now() - settledAt > 300) resolve();
          else requestAnimationFrame(next);
        };
        next();
      });
      // eslint-disable-next-line no-new-func
      const action = new Function('input', `return (${source})(input);`);
      const outcome = await action(input);
      settledAt = performance.now();
      await sampling;
      return { outcome, frames };
    },
    { source: run.toString(), input: arg }
  );
};

const switchIn = (input) => window.diracSwitchAccount(input.account, input.destination);

const compress = (frames) =>
  frames.filter((frame, index) => {
    if (!index) return true;
    const same = (one) => JSON.stringify({ ...one, t: 0 });
    return same(frame) !== same(frames[index - 1]);
  });

/**
 * @typedef {object} FrameRules
 * @property {string} from
 * @property {string} to
 * @property {string | undefined} fromUrl
 * @property {string | undefined} toUrl
 * @property {(userId: string | null) => string[]} foreign
 * @property {boolean} rail
 * @property {string} [ownTitle]
 */

/**
 * Checks the frames of a switch from `from` to `to`: never the loading
 * screen, the frame and content always there, the old account only at its
 * old address and the new one only at its new address, never back, and no
 * title of another account's rooms.
 */
/** @param {string} label @param {any[]} frames @param {FrameRules} rules */
const checkFrames = (label, frames, { from, to, fromUrl, toUrl, foreign, rail, ownTitle }) => {
  const problems = [];
  const toSeen = frames.findIndex((frame) => frame.account === to);
  frames.forEach((frame, index) => {
    const note = (what) => problems.push(`${what} at ${frame.t} ms`);
    if (frame.loading) note('loading screen');
    if (!frame.layout) note('no client frame');
    if (rail && !frame.rail) note('no rail');
    if (!frame.content) note('blank content');
    if (frame.account !== from && frame.account !== to) note(`account ${frame.account}`);
    if (toSeen >= 0 && index > toSeen && frame.account !== to) note('back to the old account');
    if (frame.account === from && from !== to && frame.url !== fromUrl) {
      note(`old account at ${frame.url}`);
    }
    if (frame.account === to && toUrl && frame.url !== toUrl) note(`new account at ${frame.url}`);
    // The address bar never names the other account's address while the
    // account on screen can be used.
    const same = (x, y) =>
      (x ?? '').replace(/\/+$/, '') === decodeURIComponent(y ?? '').replace(/\/+$/, '');
    if (frame.usable && frame.url && !same(frame.bar.split('?')[0], frame.url.split('?')[0])) {
      note(
        `${frame.account === from ? 'old' : 'new'} account usable at ${
          frame.url
        } while the address is ${frame.bar}`
      );
    }
    if (frame.title && foreign(frame.account).includes(frame.title)) {
      note(`${frame.account} shows "${frame.title}"`);
    }
    if (frame.groups !== frames[0].groups) note(`${frame.groups} account groups`);
    // The rail stays where it was, unless its content leaves no room to.
    const kept =
      frames[0].railTop === null ? null : Math.min(frames[0].railTop, frame.railMax ?? 0);
    if (frame.railTop !== kept) note(`rail scrolled to ${frame.railTop} of ${frame.railMax}`);
    if (ownTitle && frame.account === to && index > toSeen && frame.title !== ownTitle) {
      if (frame.title !== null || !frame.timeline) note(`title ${frame.title}`);
    }
  });
  console.log(
    `${label}: ${frames.length} frames; ${problems.length} problems; ${JSON.stringify(
      compress(frames)
    )}`
  );
  if (!measure) assert.deepEqual(problems, [], label);
  assert.ok(toSeen >= 0 || from === to, `${label}: the account switched to never showed`);
};

const shownAccount = (page) => page.evaluate(() => document.documentElement.dataset.account);

const run = async (context, page) => {
  const { devices, hall, outsider } = await seed();
  const byUser = new Map(devices.map((entry) => [entry.me.userId, entry]));
  const allTitles = devices.flatMap(titlesOf);
  const foreign = (userId) => {
    const own = byUser.get(userId);
    return own ? allTitles.filter((title) => !titlesOf(own).includes(title)) : [];
  };

  // The first account signs in on the login page, the others with Add Account.
  await page.goto(`${base}/`);
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  await fillLogin(page, accounts[0].user, accounts[0].password);
  await page.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
  for (const account of accounts.slice(1)) await addAccount(page, account);
  // Read receipts go out only from the window that has the focus.
  await page.bringToFront();
  await page.waitForFunction(() => document.hasFocus(), null, PATIENCE);
  await page.waitForFunction(() => typeof window.diracSwitchAccount === 'function');

  const open = async (entry, destination) => {
    const outcome = await page.evaluate(switchIn, { account: entry.me.userId, destination });
    assert.equal(outcome.status, 'opened', JSON.stringify(outcome));
    await page.waitForFunction(
      (userId) => document.documentElement.dataset.account === userId,
      entry.me.userId
    );
    return outcome;
  };
  const titleShows = (title) =>
    page.locator('[data-testid="room-title"]', { hasText: title }).first().waitFor(PATIENCE);

  // Each account has been to its lounge, then to its garden: the garden is
  // the last room of its space. Every account's rooms are synced first.
  for (const entry of devices) {
    await until(async () => {
      const outcome = await page.evaluate(switchIn, {
        account: entry.me.userId,
        destination: { kind: 'room', roomId: entry.lounge },
      });
      assert.equal(outcome.status, 'opened');
    });
    await titleShows(`${entry.who}'s Lounge`);
    await open(entry, { kind: 'room', roomId: entry.garden });
    await titleShows(`${entry.who}'s Garden`);
    await page.getByText(`${entry.who} waters the garden`).first().waitFor(PATIENCE);
  }

  // Another account on the rail, as the first account is open: its picture
  // counts its direct chats, Home rooms and invites; its folder opens and
  // closes in place; Mark as Read from its menu reads as that account only.
  {
    const [a, b] = devices;
    await page.setViewportSize({ width: widths[0], height: 900 });
    await open(a, { kind: 'room', roomId: a.lounge });
    const other = `[data-testid="account-group"][data-account="${b.me.userId}"]`;
    const picture = page.locator(`${other} [data-testid="account-home"]`);
    const badge = picture.getByTestId('unread-badge');
    const count = async () =>
      (await badge.count()) === 0 ? 0 : Number(await badge.getAttribute('data-count'));
    // What Home already counts: the shared room's first message.
    await page.waitForTimeout(2000);
    const base = await count();
    const chat = await outsider.createRoom({
      is_direct: true,
      invite: [b.me.userId],
      preset: 'trusted_private_chat',
    });
    await b.me.join(chat);
    const direct = (await b.me.getAccountData('m.direct').catch(() => ({}))) ?? {};
    await b.me.setAccountData('m.direct', { ...direct, [outsider.userId]: [chat] });
    await outsider.send(chat, 'one for the second account');
    await outsider.send(chat, 'and another');
    await until(async () => assert.equal(await count(), base + 2));
    const invite = await outsider.createRoom({ name: 'Invitation', invite: [b.me.userId] });
    await until(async () => assert.equal(await count(), base + 3));
    assert.equal(await badge.getAttribute('data-highlight'), 'true');

    const folder = page.locator(`${other} [data-folder-id="folder-clubs"]`);
    const club = page.locator(`${other} button[data-id="${b.clubs[0]}"]`);
    await folder.first().waitFor(PATIENCE);
    assert.equal(await club.count(), 0, 'a closed folder shows its spaces in small');
    await folder.first().click();
    await club.waitFor(PATIENCE);
    await page.locator(`${other} [aria-label="Close folder"]`).click();
    await club.waitFor({ state: 'detached', ...PATIENCE });

    await picture.click({ button: 'right' });
    const markRead = page.getByRole('button', { name: 'Mark as Read', exact: true });
    await markRead.click();
    await markRead.waitFor({ state: 'detached', ...PATIENCE });
    // Home is read for the second account; the invite still counts.
    await until(async () => assert.equal(await count(), 1));
    assert.equal(await shownAccount(page), a.me.userId);
    await outsider.post(`/rooms/${encodeURIComponent(invite)}/leave`, {}).catch(() => undefined);
  }

  for (const width of widths) {
    const phone = width < 750;
    await page.setViewportSize({ width, height: phone ? 844 : 900 });
    const label = (what) => `${width}px ${accounts.length} accounts: ${what}`;
    const [a, b, c] = devices;
    await open(a, { kind: 'room', roomId: a.lounge });
    await titleShows(`${a.who}'s Lounge`);

    // To another account's space: it opens at the room last open there
    // (on a phone, the space's room list).
    let fromUrl = await page.evaluate(() => document.documentElement.dataset.path);
    let sampled = await sampleSwitch(page, switchIn, {
      account: b.me.userId,
      destination: { kind: 'space', spaceId: b.space },
    });
    assert.equal(sampled.outcome.status, 'opened', JSON.stringify(sampled.outcome));
    let toUrl = await page.evaluate(() => document.documentElement.dataset.path);
    if (!phone)
      assert.match(decodeURIComponent(toUrl), new RegExp(b.garden.replace(/[$.]/g, '\\$&')));
    checkFrames(label('room to a space of another account'), sampled.frames, {
      from: a.me.userId,
      to: b.me.userId,
      fromUrl,
      toUrl,
      foreign,
      rail: !phone,
      ownTitle: phone ? undefined : `${b.who}'s Garden`,
    });

    // To the Home of a third account (or back to the first).
    const third = c ?? a;
    fromUrl = toUrl;
    sampled = await sampleSwitch(page, switchIn, {
      account: third.me.userId,
      destination: { kind: 'home' },
    });
    assert.equal(sampled.outcome.status, 'opened');
    toUrl = await page.evaluate(() => document.documentElement.dataset.path);
    checkFrames(label('space to Home of another account'), sampled.frames, {
      from: b.me.userId,
      to: third.me.userId,
      fromUrl,
      toUrl,
      foreign,
      rail: true,
    });

    // To a room of another account, as a notification opens it.
    const fourth = third === a ? b : a;
    fromUrl = toUrl;
    sampled = await sampleSwitch(page, switchIn, {
      account: fourth.me.userId,
      destination: { kind: 'room', roomId: fourth.notes },
    });
    assert.equal(sampled.outcome.status, 'opened');
    toUrl = await page.evaluate(() => document.documentElement.dataset.path);
    checkFrames(label('Home to a room of another account'), sampled.frames, {
      from: third.me.userId,
      to: fourth.me.userId,
      fromUrl,
      toUrl,
      foreign,
      rail: !phone,
      ownTitle: `${fourth.who}'s Notes`,
    });

    // At the same address: the room both accounts are in. It shows as the
    // other account, as a step of its own that Back undoes.
    await open(a, { kind: 'room', roomId: hall });
    await titleShows('Shared Hall');
    const historyLength = await page.evaluate(() => history.length);
    fromUrl = await page.evaluate(() => document.documentElement.dataset.path);
    sampled = await sampleSwitch(page, switchIn, {
      account: b.me.userId,
      destination: { kind: 'room', roomId: hall },
    });
    assert.equal(sampled.outcome.status, 'opened');
    toUrl = await page.evaluate(() => document.documentElement.dataset.path);
    assert.equal(toUrl, fromUrl);
    assert.equal(await page.evaluate(() => history.length), historyLength + 1);
    checkFrames(label('same address, other account'), sampled.frames, {
      from: a.me.userId,
      to: b.me.userId,
      fromUrl,
      toUrl,
      foreign,
      rail: !phone,
      ownTitle: 'Shared Hall',
    });

    // A message written here goes out as the account on the screen, and
    // its draft stays with it.
    const composer = page.locator('[data-editable-name="RoomInput"]');
    const asB = `from ${b.who} at ${width}px`;
    await say(page, asB);
    await until(async () => {
      const latest = await outsider.latest(hall, 30);
      const sent = latest.find((event) => event.content?.body === asB);
      assert.ok(sent, 'the message reached the room');
      assert.equal(sent.sender, b.me.userId);
    });
    await composer.click();
    await page.keyboard.type(`draft of ${b.who}`);

    // Back returns to the first account at the same room; its composer has
    // no draft of the other account, and what it sends is its own.
    fromUrl = await page.evaluate(() => document.documentElement.dataset.path);
    sampled = await sampleSwitch(
      page,
      () =>
        new Promise((resolve) => {
          window.history.back();
          setTimeout(resolve, 800);
        }),
      undefined
    );
    checkFrames(label('Back to the other account'), sampled.frames, {
      from: b.me.userId,
      to: a.me.userId,
      fromUrl,
      toUrl: fromUrl,
      foreign,
      rail: !phone,
      ownTitle: 'Shared Hall',
    });
    await titleShows('Shared Hall');
    assert.ok(!(await composer.innerText()).includes(`draft of ${b.who}`));
    const asA = `from ${a.who} at ${width}px`;
    await say(page, asA);
    await until(async () => {
      const latest = await outsider.latest(hall, 30);
      const sent = latest.find((event) => event.content?.body === asA);
      assert.ok(sent, 'the message reached the room');
      assert.equal(sent.sender, a.me.userId);
    });
    // Forward goes back to the other account, with its draft.
    await page.goForward();
    await page.waitForFunction(
      (userId) => document.documentElement.dataset.account === userId,
      b.me.userId
    );
    await until(async () => assert.ok((await composer.innerText()).includes(`draft of ${b.who}`)));
    await composer.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');

    // Mark as Read acts for the account on the screen: a message arrives in
    // the hall while the first account looks at its own notes; marked read
    // from the second account's room list, the hall is read there and still
    // unread for the first account.
    await open(a, { kind: 'room', roomId: a.notes });
    await titleShows(`${a.who}'s Notes`);
    await outsider.send(hall, `ping at ${width}px`);
    const hallRow = page.locator(`[data-room-id="${hall}"]`).first();
    const unreadIn = async (entry) => {
      await open(entry, { kind: 'home' });
      await hallRow.waitFor(PATIENCE);
      return hallRow.getAttribute('data-highlight');
    };
    await until(async () => assert.equal(await unreadIn(a), 'true'));
    await until(async () => assert.equal(await unreadIn(b), 'true'));
    await hallRow.click({ button: 'right' });
    const markRead = page.getByRole('button', { name: 'Mark as Read', exact: true });
    await markRead.click();
    await markRead.waitFor({ state: 'detached', ...PATIENCE });
    await until(async () => assert.equal(await hallRow.getAttribute('data-highlight'), 'false'));
    // The first account's backend has had time to hear of a read too.
    await page.waitForTimeout(2000);
    assert.equal(await unreadIn(a), 'true', 'the first account did not read the hall');
    await until(async () => assert.equal(await unreadIn(b), 'false'));

    // Many switches in a row: the last one wins, and no frame shows an
    // account that was only passed through.
    if (c) {
      await open(a, { kind: 'room', roomId: a.lounge });
      await titleShows(`${a.who}'s Lounge`);
      fromUrl = await page.evaluate(() => document.documentElement.dataset.path);
      sampled = await sampleSwitch(
        page,
        async (input) => {
          const first = window.diracSwitchAccount(input.b, { kind: 'space', spaceId: input.space });
          const second = window.diracSwitchAccount(input.c, { kind: 'home' });
          return { first: await first, second: await second };
        },
        { b: b.me.userId, c: c.me.userId, space: b.space }
      );
      assert.equal(sampled.outcome.first.status, 'superseded');
      assert.equal(sampled.outcome.second.status, 'opened');
      toUrl = await page.evaluate(() => document.documentElement.dataset.path);
      checkFrames(label('two switches at once'), sampled.frames, {
        from: a.me.userId,
        to: c.me.userId,
        fromUrl,
        toUrl,
        foreign,
        rail: true,
      });
      assert.equal(await shownAccount(page), c.me.userId);
    }

    // The rail itself: another account's space and another account's
    // avatar switch in one click each, the rail scrolled to its end stays
    // there, and a group collapses to its avatar and opens again.
    const group = (entry) => `[data-testid="account-group"][data-account="${entry.me.userId}"]`;
    const railClick = (selector) =>
      sampleSwitch(
        page,
        (target) =>
          new Promise((resolve) => {
            const before = document.documentElement.dataset.account;
            const element = document.querySelector(target);
            if (!element) {
              resolve({ status: 'missing' });
              return;
            }
            element.click();
            const began = performance.now();
            const wait = () => {
              const now = document.documentElement.dataset.account;
              if (now !== before)
                setTimeout(() => resolve({ status: 'opened', account: now }), 400);
              else if (performance.now() - began > 10_000) resolve({ status: 'timeout' });
              else requestAnimationFrame(wait);
            };
            wait();
          }),
        selector
      );
    await open(a, phone ? { kind: 'home' } : { kind: 'room', roomId: a.lounge });
    await page.locator(group(b)).waitFor(PATIENCE);
    // As far down as the rail scrolls, as a turn of the user's wheel does.
    await page.evaluate(() => {
      const rail = document.querySelector('[data-testid="rail-scroll"]');
      if (!rail) return;
      rail.dispatchEvent(new WheelEvent('wheel', { deltaY: 2000 }));
      rail.scrollTop = rail.scrollHeight;
    });
    await page.waitForFunction(() => {
      const rail = document.querySelector('[data-testid="rail-scroll"]');
      return !rail || rail.scrollHeight - rail.clientHeight < 1 || rail.scrollTop > 0;
    });
    fromUrl = await page.evaluate(() => document.documentElement.dataset.path);
    sampled = await railClick(`${group(b)} button[data-id="${b.space}"]`);
    assert.equal(sampled.outcome.status, 'opened', JSON.stringify(sampled.outcome));
    toUrl = await page.evaluate(() => document.documentElement.dataset.path);
    if (!phone) await titleShows(`${b.who}'s Garden`);
    checkFrames(label("rail: another account's space"), sampled.frames, {
      from: a.me.userId,
      to: b.me.userId,
      fromUrl,
      toUrl,
      foreign,
      rail: true,
      ownTitle: phone ? undefined : `${b.who}'s Garden`,
    });
    fromUrl = toUrl;
    sampled = await railClick(`${group(a)} [data-testid="account-home"]`);
    assert.equal(sampled.outcome.status, 'opened', JSON.stringify(sampled.outcome));
    toUrl = await page.evaluate(() => document.documentElement.dataset.path);
    assert.match(toUrl, /^\/home\//);
    checkFrames(label("rail: another account's avatar"), sampled.frames, {
      from: b.me.userId,
      to: a.me.userId,
      fromUrl,
      toUrl,
      foreign,
      rail: !phone || toUrl === '/home/',
    });
    const toggle = page.locator(`${group(b)} [data-testid="account-toggle"]`);
    await toggle.click();
    await page.locator(`${group(b)} [aria-expanded="false"]`).waitFor(PATIENCE);
    // Its spaces slide shut and can no longer be reached.
    await page.waitForFunction(
      (selector) => {
        const shut = document.querySelector(`${selector} [inert]`);
        return !!shut && shut.getBoundingClientRect().height < 1;
      },
      group(b),
      PATIENCE
    );
    await toggle.click();
    await page.locator(`${group(b)} button[data-id="${b.space}"]`).waitFor(PATIENCE);

    // A space the account is not in opens its Home; an account not on this
    // device is refused and nothing changes.
    const before = await shownAccount(page);
    const refused = await page.evaluate(switchIn, {
      account: '@nobody:example.org',
      destination: { kind: 'home' },
    });
    assert.equal(refused.status, 'failed');
    assert.equal(refused.reason, 'unknown');
    assert.equal(await shownAccount(page), before);
    const gone = await page.evaluate(switchIn, {
      account: a.me.userId,
      destination: { kind: 'space', spaceId: b.space },
    });
    assert.equal(gone.status, 'opened');
    assert.match(gone.path, /^\/home\/$/);
  }
  assert.deepEqual(errors, []);
};

const browser = await launchBackendBrowser(browserName);
try {
  const context = await browser.newContext({ viewport: { width: widths[0], height: 900 } });
  const config = {
    defaultHomeserver: 0,
    homeserverList: [homeserver],
    allowCustomHomeservers: false,
    hashRouter: { enabled: true, basename: '/' },
  };
  await context.route('**/config.json', (route) => route.fulfill({ json: config }));
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    await run(context, page);
  } catch (error) {
    console.error(['URL', page.url()].join(': '));
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...consoleLines.slice(-15)].join(' | '));
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, accounts: accounts.length, widths }));
  await context.close();
} finally {
  await browser.close();
}
