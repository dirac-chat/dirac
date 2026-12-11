// Two people use Dirac and write to each other in a direct chat, each in an
// app of their own, with the member list open on both sides: whether anyone
// who is there ever stands under "Offline". The list is read on both sides
// about twice a second, for all of these:
//
//   - a plain chat of CHAT_SECONDS (default 45; minutes to reproduce by hand);
//   - the beats that keep the friend online fail for longer than a
//     homeserver keeps a device it does not hear from, then work again, as
//     after a computer slept;
//   - the friend's homeserver answers slowly;
//   - the friend's homeserver refuses to tell about presence (the proxy
//     answers like one with presence off): no "Offline" heading at all, and
//     Settings say so;
//   - someone else in the room never said anything about their presence:
//     not "Offline" either.
//
// Only Dirac tells the two accounts' presence. It needs what the `app` suite
// needs, and three accounts. `SECTION_SCREENSHOTS` names a directory for a
// picture of each side's list after every step.

import assert from 'node:assert/strict';
import { device } from './support/homeserver.mjs';
import { faultProxy } from './support/faultProxy.mjs';
import { launchBackendBrowser } from './support/backendBrowser.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 3) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and three DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const CHAT_SECONDS = Number(process.env.CHAT_SECONDS ?? 45);
const only = process.env.SECTIONS_ONLY ? process.env.SECTIONS_ONLY.split(',') : undefined;
const PATIENCE = { timeout: 60_000 };
const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'msedge');
const failures = [];
const startedAt = Date.now();
const clock = () => `${((Date.now() - startedAt) / 1000).toFixed(0)}s`;

/** The member list as it stands: who is listed under which heading. */
const sectionsOf = (page) =>
  page.evaluate(() => {
    const drawer = document.querySelector('[data-testid="members-drawer"]');
    const rows = [...(drawer?.querySelectorAll('[data-index]') ?? [])].sort(
      (a, b) => Number(a.getAttribute('data-index')) - Number(b.getAttribute('data-index'))
    );
    const sections = [];
    rows.forEach((row) => {
      const member = row.querySelector('[data-user-id]');
      if (!member) {
        sections.push({ name: (row.textContent ?? '').split(' — ')[0], users: [] });
        return;
      }
      sections.at(-1)?.users.push({
        id: member.getAttribute('data-user-id'),
        badge: member.querySelector('[data-presence]')?.getAttribute('data-presence') ?? null,
      });
    });
    return sections;
  });

const sectionOf = (sections, userId) =>
  sections.find((section) => section.users.some((user) => user.id === userId))?.name;

const openSide = async (name, account, proxy, roomId) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.on('pageerror', (error) => failures.push(`${name}: ${error.message}`));
  await page.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.account, undefined, PATIENCE);
  await page.goto(`${base}/#/direct/${encodeURIComponent(roomId)}/`);
  await page.locator('[data-editable-name="RoomInput"]').waitFor(PATIENCE);
  const drawer = page.getByTestId('members-drawer');
  if ((await drawer.count()) === 0) {
    await page.getByRole('button', { name: 'Members', exact: true }).click(PATIENCE);
  }
  await drawer.locator('[data-user-id]').first().waitFor(PATIENCE);
  return { name, page, context, proxy };
};

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const quiet = await device(homeserver, accounts[2]);
  const chat = await me.createRoom({
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [friend.userId],
  });
  await friend.join(chat);
  await me.setAccountData('m.direct', { [friend.userId]: [chat] });
  await friend.setAccountData('m.direct', { [me.userId]: [chat] });
  await me.send(chat, 'Are you around?');

  const mine = await faultProxy(homeserver);
  const theirs = await faultProxy(homeserver);
  const left = await openSide('me', accounts[0], mine, chat);
  const right = await openSide('friend', accounts[1], theirs, chat);
  const sides = [left, right];
  const names = new Map([
    [me.userId, 'me'],
    [friend.userId, 'friend'],
    [quiet.userId, 'quiet'],
  ]);

  let turn = 0;
  const write = async () => {
    turn += 1;
    const { page } = sides[turn % 2];
    await page.locator('[data-editable-name="RoomInput"]').click();
    await page.keyboard.type(`Message number ${turn}`);
    await page.keyboard.press('Enter');
  };

  /**
   * Chats for `seconds`, a message every eight from one side and the other
   * by turns, and returns every list that had anyone in `present` under
   * "Offline", and each side's changes of section.
   */
  const watch = async (seconds, present, { chatting = true } = {}) => {
    const offline = [];
    const moves = [];
    const before = new Map();
    const end = Date.now() + seconds * 1000;
    let next = 0;
    while (Date.now() < end) {
      if (chatting && Date.now() >= next) {
        next = Date.now() + 8_000;
        // eslint-disable-next-line no-await-in-loop
        await write();
      }
      for (const side of sides) {
        // eslint-disable-next-line no-await-in-loop
        const sections = await sectionsOf(side.page);
        sections.forEach((section) =>
          section.users.forEach(({ id, badge }) => {
            const key = `${side.name} sees ${names.get(id)}`;
            if (section.name === 'Offline' && present.includes(id)) {
              offline.push(`${clock()} ${key} under Offline`);
            }
            const now = `${section.name}${badge ? ` (${badge})` : ''}`;
            if (before.get(key) !== now) {
              if (before.has(key)) moves.push(`${clock()} ${key}: ${before.get(key)} -> ${now}`);
              before.set(key, now);
            }
          })
        );
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 400);
      });
    }
    return { offline, moves, last: Object.fromEntries(before) };
  };

  const shoot = async (name) => {
    const dir = process.env.SECTION_SCREENSHOTS;
    if (!dir) return;
    for (const side of sides) {
      // eslint-disable-next-line no-await-in-loop
      await side.page.screenshot({ path: `${dir}/${name}-${side.name}.png` });
    }
  };

  const step = async (name, body) => {
    if (only && !only.includes(name)) return;
    console.log(`${clock()} ${name}`);
    try {
      await body();
    } catch (error) {
      failures.push(`${name}: ${error.message}`);
      console.log(`  FAIL ${error.message}`);
    }
    mine.faults = {};
    theirs.faults = {};
    await shoot(name);
  };
  const both = [me.userId, friend.userId];
  const report = ({ offline, moves, last }) => {
    console.log(`  under Offline in ${offline.length} looks; now ${JSON.stringify(last)}`);
    moves.slice(0, 12).forEach((move) => console.log(`  ${move}`));
  };
  // Presence off (a homeserver without it): nothing but the last steps apply.
  const keepsPresence = async () => {
    const path = `/presence/${encodeURIComponent(me.userId)}/status`;
    await me.put(path, { presence: 'unavailable' }).catch(() => undefined);
    return (await me.get(path).catch(() => ({ presence: 'offline' }))).presence !== 'offline';
  };
  const withPresence = await keepsPresence();

  await step('chat', async () => {
    // The lists settle first: everyone is asked about within seconds.
    await watch(12, [], { chatting: true });
    const seen = await watch(CHAT_SECONDS, both);
    report(seen);
    assert.deepEqual(seen.offline.slice(0, 5), [], 'someone who writes is under Offline');
    assert.deepEqual(seen.moves, [], 'rows moved between sections while nothing changed');
  });

  if (withPresence) {
    await step('lapse', async () => {
      theirs.faults = {
        paths: '/read_markers$|/presence/|/v3/sync$',
        unavailableShare: 1,
      };
      await watch(50, [], { chatting: false });
      theirs.faults = {};
      // Nothing written for a while: no message says they are there. Their
      // own list never has them under Offline; mine has them back within
      // half a minute of the beats working again.
      await watch(30, [], { chatting: false });
      const seen = await watch(20, both, { chatting: false });
      report(seen);
      assert.deepEqual(seen.offline.slice(0, 5), [], 'under Offline after a lapse');
    });

    await step('slow', async () => {
      theirs.faults = { paths: '/presence/', delayMs: [1500, 1800] };
      await watch(20, [], { chatting: false });
      const seen = await watch(40, both);
      report(seen);
      assert.deepEqual(seen.offline.slice(0, 5), [], 'under Offline on a slow homeserver');
    });
  }

  await step('never', async () => {
    await me.invite(chat, quiet.userId);
    await quiet.join(chat);
    for (const side of sides) {
      // eslint-disable-next-line no-await-in-loop
      await side.page
        .getByTestId('members-drawer')
        .locator(`[data-user-id="${quiet.userId}"]`)
        .waitFor(PATIENCE);
    }
    await watch(8, [], { chatting: false });
    const seen = await watch(10, [...both, quiet.userId]);
    report(seen);
    assert.deepEqual(seen.offline.slice(0, 5), [], 'under Offline on no evidence');
    // They write, with a client that tells nothing: there, at once.
    await quiet.send(chat, 'I only just got here');
    const deadline = Date.now() + 15_000;
    let shown;
    while (shown !== 'online' && Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      shown = (await sectionsOf(left.page))
        .flatMap((section) => section.users)
        .find((user) => user.id === quiet.userId)?.badge;
    }
    assert.equal(shown, 'online', 'someone who just wrote');
    const sections = await sectionsOf(left.page);
    assert.notEqual(sectionOf(sections, quiet.userId), 'Offline');
  });

  await step('settings', async () => {
    const { page } = left;
    const note = page.getByTestId('presence-off-note');
    await page.evaluate(() => {
      window.location.hash = `${window.location.hash}`;
    });
    await page.getByRole('button', { name: 'Settings', exact: true }).first().click(PATIENCE);
    const setting = page.getByText('Show Presence', { exact: true });
    await setting.waitFor(PATIENCE);
    await setting.scrollIntoViewIfNeeded();
    if (withPresence) assert.equal(await note.count(), 0, 'a note though presence works');
    else await note.waitFor(PATIENCE);
    await shoot('settings-open');
    await page.keyboard.press('Escape');
  });

  await Promise.all(sides.map((side) => side.context.close()));
  mine.close();
  theirs.close();
};

try {
  await run();
} catch (error) {
  failures.push(error.stack ?? String(error));
}
await browser.close();
if (failures.length > 0) {
  console.log(`FAIL\n${failures.join('\n')}`);
  process.exit(1);
}
console.log('ok');
process.exit(0);
