// A room is read on its own only up to the newest message the user has seen:
// painted at the bottom of the timeline, nothing over it, the window in
// focus. Messages that come in as the room opens, under a dialog, below the
// part scrolled to, while the previous room's frame is still up, or while
// the window is in the background stay unread until they are on screen, and
// the homeserver's read marker says so. The backend's timeline updates and
// the page's read requests are held at the worker boundary to place a
// message where it is known to the backend but not yet painted. It needs
// what the `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually } from './support/homeserver.mjs';
import { installReadControls } from './support/readControls.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const PATIENCE = { timeout: 60_000 };
// Longer than the timeline waits before it reads (600 ms after a change,
// 800 ms before deciding on Jump to Unread) and two frames.
const SETTLE = 2500;
const errors = [];

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
const tall = (text, lines = 4) => [text, ...Array.from({ length: lines }, () => 'more')].join('\n');

/** A room read up to a message, with one unread message after it. */
const room = async (name, { history = 0 } = {}) => {
  const roomId = await me.createRoom({ name, preset: 'public_chat' });
  await friend.join(roomId);
  for (let index = 0; index < history; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await friend.send(roomId, tall(`${name} history ${index}`));
  }
  const read = await friend.send(roomId, `${name} read`);
  await me.post(`/rooms/${encodeURIComponent(roomId)}/read_markers`, {
    'm.fully_read': read,
    'm.read': read,
  });
  const unread = await friend.send(roomId, `${name} unread`);
  return { roomId, name, read, unread };
};
const fullyRead = async ({ roomId }) =>
  (
    await me
      .get(
        `/user/${encodeURIComponent(me.userId)}/rooms/${encodeURIComponent(
          roomId
        )}/account_data/m.fully_read`
      )
      .catch(() => undefined)
  )?.event_id;
const settledAt = async (target, eventId, why) => {
  await new Promise((resolve) => {
    setTimeout(resolve, SETTLE);
  });
  assert.equal(await fullyRead(target), eventId, why);
};
const readUpTo = (target, eventId, why) =>
  eventually(async () => (await fullyRead(target)) === eventId, PATIENCE).catch(async () => {
    assert.fail(`${why}: the marker is on ${await fullyRead(target)}, not ${eventId}`);
  });

const opening = await room('Opening');
const dialog = await room('Dialog');
const fold = await room('Fold', { history: 8 });
const origin = await room('Origin');
const held = await room('Held');
const background = await room('Background');
const together = await room('Together');
const placement = await room('Placement');
const own = await room('Own');
let receipt;
for (let index = 0; index < 8; index += 1) {
  // eslint-disable-next-line no-await-in-loop
  receipt = await friend.send(placement.roomId, tall(`Placement later ${index}`));
}
await friend.send(placement.roomId, 'Placement latest');

const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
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
await context.addInitScript(installReadControls);
const page = await context.newPage();
page.on('pageerror', (error) => errors.push(error.message));
const controls = (name, ...args) =>
  page.evaluate(
    ([method, values]) => Reflect.get(window, 'readControls')[method](...values),
    [name, args]
  );
const timeline = page.getByTestId('timeline');
const row = (text) => timeline.locator('[data-item-id]').filter({ hasText: text }).first();
/** Whether the row's text is in the view, as the user sees it. */
const inView = (text) =>
  timeline.evaluate((scroll, wanted) => {
    const view = scroll.getBoundingClientRect();
    return Array.from(scroll.querySelectorAll('[data-item-id]')).some((element) => {
      const box = element.getBoundingClientRect();
      return (
        element.textContent?.includes(wanted) && box.bottom > view.top && box.top < view.bottom
      );
    });
  }, text);
const painted = (text) => eventually(() => inView(text), PATIENCE);
const results = [];
/** Runs one case; a failure is recorded, holds are let go, and the next case runs. */
const check = async (name, rooms, body) => {
  try {
    await body();
    results.push(`PASS ${name}`);
  } catch (error) {
    results.push(`FAIL ${name}: ${String(error?.message ?? error).split('\n')[0]}`);
  } finally {
    // A dialog a failed case left open goes (Escape reads only that room).
    await page.keyboard.press('Escape');
    await page.mouse.click(4, 4);
    await controls('releaseReads');
    await controls('setFocus', true);
    await Promise.all(rooms.map((target) => controls('releaseTimeline', target.roomId)));
  }
};
const open = async (target) => {
  await page.locator(`[data-room-id="${target.roomId}"]`).first().click(PATIENCE);
  await page.getByTestId('room-title').getByText(target.name, { exact: true }).waitFor(PATIENCE);
};

try {
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.locator(`[data-room-id="${background.roomId}"]`).first().waitFor(PATIENCE);

  // 1. A message that comes in as the room opens: the read the timeline
  // sends for what it painted reaches the backend after the message did.
  await check(
    'a message arriving as the room opens stays unread until painted',
    [opening],
    async () => {
      await controls('holdReads');
      await open(opening);
      await painted(`${opening.name} unread`);
      await eventually(async () => (await controls('heldReadCount')) > 0, PATIENCE);
      await controls('holdTimeline', opening.roomId);
      const arriving = await friend.send(opening.roomId, `${opening.name} arriving`);
      await eventually(() => controls('heldHas', opening.roomId, arriving), PATIENCE);
      await controls('releaseReads');
      await settledAt(opening, opening.unread, 'a message not yet painted stays unread');
      const sent = (await controls('reads')).filter(({ roomId }) => roomId === opening.roomId);
      assert.ok(
        sent.length > 0 && sent.every(({ upTo }) => upTo === opening.unread),
        `the opening read names the painted message: ${JSON.stringify(sent)}`
      );
      await controls('releaseTimeline', opening.roomId);
      await painted(`${opening.name} arriving`);
      await readUpTo(opening, arriving, 'the message is read once painted');
    }
  );

  // 2. Under a dialog: the message is rendered, but the dialog is over it.
  await check(
    'a message under a dialog stays unread until the dialog closes',
    [dialog],
    async () => {
      await open(dialog);
      await painted(`${dialog.name} unread`);
      await readUpTo(dialog, dialog.unread, 'the open room is read');
      await page.getByRole('button', { name: 'More options' }).click();
      await page.getByRole('button', { name: 'Invite', exact: true }).click();
      const covered = () =>
        timeline.evaluate((scroll) => {
          const view = scroll.getBoundingClientRect();
          const hit = document.elementFromPoint(view.left + view.width / 2, view.bottom - 20);
          return !!hit && !scroll.contains(hit);
        });
      await eventually(covered, PATIENCE).catch(() => assert.fail('the dialog never covered'));
      const underDialog = await friend.send(dialog.roomId, `${dialog.name} under`);
      await row(`${dialog.name} under`).waitFor({ state: 'attached', ...PATIENCE });
      await settledAt(dialog, dialog.unread, 'a message under a dialog stays unread');
      // One more the backend has and the page has not painted: Escape that
      // closes the dialog only closes it, and does not read that one.
      await controls('holdTimeline', dialog.roomId);
      const notPainted = await friend.send(dialog.roomId, `${dialog.name} not painted`);
      await eventually(() => controls('heldHas', dialog.roomId, notPainted), PATIENCE).catch(() =>
        assert.fail('the last message never reached the page')
      );
      // Escape in a field does not close the dialog: back from the address
      // field to the dialog's close button, which is before it.
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Escape');
      await eventually(async () => !(await covered()), PATIENCE).catch(async () =>
        assert.fail(
          `Escape did not close the dialog (focus on ${await page.evaluate(() =>
            document.activeElement?.outerHTML.slice(0, 120)
          )})`
        )
      );
      await readUpTo(dialog, underDialog, 'the message is read once the dialog is closed');
      await settledAt(dialog, underDialog, 'the Escape that closed the dialog read nothing more');
      await controls('releaseTimeline', dialog.roomId);
      await painted(`${dialog.name} not painted`);
      await readUpTo(dialog, notPainted, 'the last message is read once painted');
    }
  );

  // 3. Below the fold: scrolled up, a new message shows only its top.
  await check('a message below the fold stays unread until scrolled to', [fold], async () => {
    await open(fold);
    await painted(`${fold.name} unread`);
    await readUpTo(fold, fold.unread, 'the open room is read');
    await timeline.evaluate((scroll) => {
      // eslint-disable-next-line no-param-reassign
      scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight - 240;
    });
    const below = await friend.send(fold.roomId, tall(`${fold.name} below`, 8));
    await row(`${fold.name} below`).waitFor({ state: 'attached', ...PATIENCE });
    // Its first line, and nothing more, at the bottom of the view.
    await timeline.evaluate((scroll, wanted) => {
      const element = Array.from(scroll.querySelectorAll('[data-item-id]')).find((candidate) =>
        candidate.textContent?.includes(wanted)
      );
      if (!element) throw new Error('no row');
      const view = scroll.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      // eslint-disable-next-line no-param-reassign
      scroll.scrollTop += box.top - (view.bottom - 24);
    }, `${fold.name} below`);
    assert.ok(await inView(`${fold.name} below`), 'the top of the new message shows');
    await settledAt(fold, fold.unread, 'a message below the fold stays unread');
    await timeline.evaluate((scroll) => {
      // eslint-disable-next-line no-param-reassign
      scroll.scrollTop = scroll.scrollHeight;
    });
    await readUpTo(fold, below, 'scrolling to the bottom reads the rest');
  });

  // 4. A room switch whose destination is held: the previous room's frame,
  // then a placeholder, while a message comes in; then the destination
  // paints without it.
  await check(
    'a message arriving during a held room switch stays unread until painted',
    [origin, held],
    async () => {
      await open(origin);
      await painted(`${origin.name} unread`);
      await readUpTo(origin, origin.unread, 'the origin is read');
      await controls('holdTimeline', held.roomId);
      await open(held);
      await eventually(async () => (await controls('heldSnapshots', held.roomId)) > 0, PATIENCE);
      const duringHold = await friend.send(held.roomId, `${held.name} during`);
      await eventually(() => controls('heldHas', held.roomId, duringHold), PATIENCE);
      assert.equal(
        (await controls('reads')).filter(({ roomId }) => roomId === held.roomId).length,
        0,
        'nothing is read while the destination is held'
      );
      await controls('releaseUntil', held.roomId, duringHold);
      await painted(`${held.name} unread`);
      await settledAt(held, held.unread, 'a message that came during the hold stays unread');
      await controls('releaseTimeline', held.roomId);
      await painted(`${held.name} during`);
      await readUpTo(held, duringHold, 'the message is read once painted');
    }
  );

  // 5. The window in the background: a message painted then is not read,
  // and one known to the backend but not painted when the window comes
  // back stays unread until it is.
  await check(
    'a message arriving in the background stays unread until painted in focus',
    [background],
    async () => {
      await open(background);
      await painted(`${background.name} unread`);
      await readUpTo(background, background.unread, 'the open room is read');
      await controls('setFocus', false);
      const away = await friend.send(background.roomId, `${background.name} away`);
      await painted(`${background.name} away`);
      await settledAt(background, background.unread, 'nothing is read without the focus');
      await controls('setFocus', true);
      await readUpTo(background, away, 'the message painted in the background is read on return');
      await controls('setFocus', false);
      await controls('holdTimeline', background.roomId);
      const onReturn = await friend.send(background.roomId, `${background.name} return`);
      await eventually(() => controls('heldHas', background.roomId, onReturn), PATIENCE);
      await controls('setFocus', true);
      await settledAt(background, away, 'a message not yet painted on return stays unread');
      await controls('releaseTimeline', background.roomId);
      await painted(`${background.name} return`);
      await readUpTo(background, onReturn, 'the message is read once painted');
    }
  );

  // 6. Escape (the whole room) and the page's own read of an older message,
  // asked in the same moment, the page's last: the read marker stays where
  // Escape put it.
  await check(
    'an older read asked with Escape does not take the marker back',
    [together],
    async () => {
      await controls('holdReads', ['timeline.markRead', 'room.markRead']);
      await open(together);
      await painted(`${together.name} unread`);
      await eventually(
        async () => (await controls('heldReadMethods')).includes('timeline.markRead'),
        PATIENCE
      );
      await controls('holdTimeline', together.roomId);
      const newest = await friend.send(together.roomId, `${together.name} newest`);
      await eventually(() => controls('heldHas', together.roomId, newest), PATIENCE);
      await page.keyboard.press('Escape');
      await eventually(
        async () => (await controls('heldReadMethods')).includes('room.markRead'),
        PATIENCE
      );
      await controls('releaseReads', 'room.markRead');
      await readUpTo(together, newest, 'Escape reads the whole room');
      await settledAt(together, newest, 'the older read did not take the marker back');
    }
  );

  // Nothing is unread for the user's own messages: they are read together,
  // with the next message of someone else or on the way out of the room.
  await check('messages of the user themselves are read together', [own], async () => {
    await open(own);
    await painted(`${own.name} unread`);
    await readUpTo(own, own.unread, 'the open room is read');
    // A read asked for again before a sync brought it back is not written
    // again (`Active::just_written`): each message read up to counts once.
    const reads = async () =>
      new Set(
        (await controls('reads'))
          .filter(({ roomId }) => roomId === own.roomId)
          .map(({ upTo }) => upTo)
      ).size;
    const before = await reads();
    const say = async (text) => {
      await page.locator('[data-editable-name="RoomInput"]').click();
      await page.keyboard.type(text);
      await page.keyboard.press('Enter');
      await painted(text);
    };
    const newest = async () =>
      (await me.get(`/rooms/${encodeURIComponent(own.roomId)}/messages?dir=b&limit=1`)).chunk[0]
        .event_id;
    for (let index = 0; index < 4; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      await say(`${own.name} said ${index}`);
    }
    await settledAt(own, own.unread, 'own messages alone are not read one by one');
    assert.equal(await reads(), before, 'a read of own messages alone was sent');
    const answer = await friend.send(own.roomId, `${own.name} answer`);
    await painted(`${own.name} answer`);
    await readUpTo(own, answer, 'the answer is read with them');
    assert.equal(await reads(), before + 1);
    await say(`${own.name} last`);
    const last = await eventually(async () => {
      const id = await newest();
      return id !== answer && id;
    }, PATIENCE);
    await settledAt(own, answer, 'the last own message waits');
    await open(opening);
    await readUpTo(own, last, 'the way out of the room reads the last');
    assert.equal(await reads(), before + 2);
  });

  await check(
    'a provisional receipt cannot fix the divider or advance the read',
    [placement],
    async () => {
      await controls('pendingMarker', placement.roomId, receipt);
      await open(placement);
      await painted('Placement latest');
      await settledAt(placement, placement.read, 'the receipt cannot advance the marker');
      const reads = await controls('reads');
      assert.ok(!reads.some(({ roomId }) => roomId === placement.roomId));
      await controls('settleMarker', placement.roomId);
      // A real room update delivers the settled marker.
      const updated = await friend.send(placement.roomId, 'Placement update');
      await painted('Placement unread');
      assert.ok(!(await inView('Placement latest')));
      await settledAt(placement, placement.read, 'the newest row is below the view');
      await timeline.evaluate((scroll) => {
        // eslint-disable-next-line no-param-reassign
        scroll.scrollTop = scroll.scrollHeight;
      });
      await painted('Placement update');
      await readUpTo(placement, updated, 'scrolling to the bottom after placement reads the rest');
    }
  );
} finally {
  await browser.close();
}
results.forEach((line) => console.log(line));
assert.deepEqual(errors, []);
assert.ok(
  results.every((line) => line.startsWith('PASS')),
  'every message stays unread until painted'
);
console.log('PASS painted reads');
