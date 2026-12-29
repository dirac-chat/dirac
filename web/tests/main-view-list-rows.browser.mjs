// A row of the room list in the whole app, on the mock backend: what it is
// under the pointer, the keyboard and a finger, what its menus do step by
// step, what is asked of the backend ahead of a room being opened, and which
// place a list leads back to.
import assert from 'node:assert/strict';
import { stopClock } from './support/clock.mjs';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const ATTIC = '!attic:example.org';
const GARDEN = '!garden:example.org';
const HARBOR = '!harbor:example.org';
const LEDGER = '!ledger:example.org';
const NOTICES = '!notices:example.org';
const TRAIL = '!trail:example.org';
const TOWN = '!town:example.org';
const MILL = '!mill:example.org';

/** Of the list, what stands from a section's heading on. */
const from = async (view, heading) => {
  const rows = await view.listed();
  return rows.slice(rows.indexOf(heading));
};
const away = (view) => view.page.mouse.move(700, 5);
const focused = (view) =>
  view.page.evaluate(() => {
    const active = document.activeElement;
    return active?.getAttribute('aria-label') ?? active?.innerText.replace(/\s+/g, ' ').trim();
  });
const child = (roomId, ts) => ({ roomId, via: ['example.org'], suggested: false, ts });
/** A town with a mill in it: the trail before the attic, and a room of the mill. */
const town = [
  ['addRoom', { roomId: TOWN, name: 'Town', isSpace: true, roomType: 'm.space' }],
  ['addRoom', { roomId: MILL, name: 'Mill', isSpace: true, roomType: 'm.space' }],
  [
    'setSpaces',
    [
      { roomId: TOWN, children: [child(TRAIL, 1), child(ATTIC, 2), child(MILL, 3)] },
      { roomId: MILL, children: [child(NOTICES, 1)] },
    ],
  ],
];
const inTown = `/${encodeURIComponent(TOWN)}/`;

/** Mutes a room by the menu of its row. */
const mute = async (view, name) => {
  await view.actOn(name, 'Notifications');
  await view.over.getByRole('menuitemcheckbox', { name: 'Mute this room' }).click();
  await view.page.keyboard.press('Escape');
  await view.over.getByText('Mute this room').waitFor({ state: 'detached' });
  await view.page.keyboard.press('Escape');
  await view.over.getByRole('button').first().waitFor({ state: 'detached' });
  await away(view);
};

await mainViewSuite((check) => {
  check('muted rooms keep the order they had in their sections', {}, async (view) => {
    for (const name of ['Trail Notes', 'Attic', 'Dov Ashby']) await mute(view, name);
    // People first; the rooms by their names.
    await eventually(() => from(view, 'MUTED'), ['MUTED', 'Dov Ashby', 'Attic', 'Trail Notes']);
    await view.world('push', TRAIL, { id: '$fog', sender: BRAM, text: 'Fog ahead' });
    // By who wrote last, once their section is closed.
    await view.button('Rooms').click();
    await eventually(() => from(view, 'MUTED'), ['MUTED', 'Dov Ashby', 'Trail Notes', 'Attic']);

    // Closed, they show nothing but the room that is open, whatever is new there.
    await view.button('Muted').click();
    await view.world('unread', TRAIL, { messages: 2, mentions: 1 });
    await view.world('unread', GARDEN, {});
    await eventually(() => from(view, 'ROOMS'), ['ROOMS', 'Ledger 4', 'MUTED']);
  });

  check('a space keeps its order, muted rooms too', { at: inTown, world: town }, async (view) => {
    const all = ['ROOMS', 'Trail Notes', 'Attic', 'MILL', 'Notices'];
    await eventually(() => from(view, 'ROOMS'), all);
    await mute(view, 'Attic');
    await mute(view, 'Trail Notes');
    const quiet = ['MILL', 'Notices', 'MUTED', 'Trail Notes', 'Attic'];
    await eventually(() => from(view, 'MILL'), quiet);
  });

  check('a space in a space that is renamed says so', { at: inTown, world: town }, async (view) => {
    await eventually(async () => (await from(view, 'MILL')).length, 2);
    await view.world('change', MILL, { name: 'Old Mill' });
    await eventually(() => from(view, 'OLD MILL'), ['OLD MILL', 'Notices']);
  });

  check('a row under the pointer has its options in place of its count', {}, async (view) => {
    const row = view.row('Garden Club');
    await row.hover();
    await view.button('Room options').waitFor();
    assert.ok(!(await row.innerText()).includes('2'), 'no count beside the options');
    await away(view);
    await view.button('Room options').waitFor({ state: 'detached' });
    await eventually(async () => (await row.innerText()).includes('2'), true, 'the count is back');

    // Pressed, it keeps them only for as long as the pointer is there.
    await row.click();
    await view.message('Rain is due tonight').waitFor();
    await view.button('Room options').waitFor();
    await away(view);
    await view.button('Room options').waitFor({ state: 'detached' });

    // An open menu holds them, and the same button closes it.
    await view.row('Attic').hover();
    const options = view.button('Room options');
    await options.click();
    await view.over.getByRole('button', { name: 'Leave Room' }).waitFor();
    assert.equal(await options.getAttribute('aria-pressed'), 'true');
    await view.page.keyboard.press('Escape');
    await view.over.getByRole('button', { name: 'Leave Room' }).waitFor({ state: 'detached' });
  });

  check('the levels of a room are chosen by the keyboard', {}, async (view) => {
    const { page, over } = view;
    const { keyboard } = page;
    await view.row('Attic').focus();
    await view.menuByKey();
    const entry = over.getByRole('button', { name: 'Notifications', exact: true });
    await entry.focus();
    await keyboard.press('Enter');
    const levels = over.getByRole('menuitemcheckbox', { name: 'Mute this room' });
    await levels.waitFor();
    assert.equal(await entry.getAttribute('aria-pressed'), 'true');
    // Away with Escape, the entry it was opened by has the keyboard again.
    await keyboard.press('Escape');
    await levels.waitFor({ state: 'detached' });
    await eventually(() => focused(view), 'Notifications');
    await keyboard.press('Escape');
    await entry.waitFor({ state: 'detached' });
    await eventually(async () => (await focused(view)).endsWith('Attic'), true, 'the row');
  });

  check('a pinned room opens by its name, not by its picture', {}, async (view) => {
    const { page } = view;
    await view.actOn('Attic', 'Pin Room');
    await away(view);
    await eventually(async () => (await from(view, 'PINNED')).slice(0, 2), ['PINNED', 'Attic']);
    const { x, y, height } = await view.row('Attic').boundingBox();
    const before = page.url();
    // What it is dragged by stands before the link.
    await page.mouse.click(x - 16, y + height / 2);
    await page.waitForTimeout(200);
    assert.equal(page.url(), before);
    await page.mouse.click(x + 40, y + height / 2);
    await view.message('Boxes are upstairs').waitFor();
  });

  check(
    'a room one rests on is asked for ahead, once',
    { before: ({ page }) => page.clock.install() },
    async (view) => {
      const { page } = view;
      await view.row('Attic').waitFor();
      // Whether the homeserver has calls is known before any room is open.
      await view.askedFor('call.transports', {});
      assert.deepEqual(await view.asked('room.warm'), []);
      // By the page's own clock: a slow machine rests on every row it passes.
      await stopClock(page);
      const options = page.getByRole('button', { name: 'Room options' });
      const over = async (name) => {
        const { x, y, height } = await view.row(name).boundingBox();
        await page.mouse.move(x + 60, y + height / 2);
        // The row under the pointer alone has its options, and its wait begins with them.
        await eventually(async () => {
          const at = await options.all();
          const [box] = await Promise.all(at.map((one) => one.boundingBox()));
          return at.length === 1 && Math.abs(box.y + box.height / 2 - y - height / 2) < 2;
        }, true);
        await page.evaluate(
          () =>
            new Promise((resolve) => {
              const { port1, port2 } = new MessageChannel();
              port1.onmessage = resolve;
              port2.postMessage(null);
            })
        );
      };
      // Rows that are only passed are not.
      for (const name of ['Attic', 'Harbor Plans', 'Notices']) {
        await over(name);
        await page.clock.runFor(100);
      }
      assert.deepEqual(await view.asked('room.warm'), []);
      await page.clock.runFor(30);
      const notices = { roomId: NOTICES, showHidden: false };
      await view.askedFor('room.warm', notices);
      await away(view);
      await eventually(() => options.count(), 0);
      await over('Notices');
      await page.clock.runFor(300);
      await view.askedFor('room.warm', notices);
      await view.row('Ledger').focus();
      await eventually(() => options.count(), 2);
      await page.clock.runFor(300);
      await view.askedFor('room.warm', notices, { roomId: LEDGER, showHidden: false });
      assert.equal((await view.asked('call.transports')).length, 1);
    }
  );

  check('what Home stands for in a search leaves out the direct chats', {}, async (view) => {
    const { page } = view;
    await view.row('Attic').waitFor();
    await page.goto(`${page.url().split('#')[0]}#/home/search/?term=tide`);
    const searched = async () => {
      const requests = await view.asked('raw.request');
      const asked = requests.find(({ path }) => path.endsWith('/search'));
      return asked?.body.search_categories.room_events.filter.rooms.sort();
    };
    await eventually(searched, [ATTIC, GARDEN, HARBOR, LEDGER, NOTICES, TRAIL]);
  });

  check('Home leads back to the page of it that was open last', { world: town }, async (view) => {
    const { page } = view;
    const home = page.getByRole('button', { name: 'Robin Vale: Home' });
    const toTown = page.getByRole('button', { name: /^Town/ });
    for (const [name, address] of [
      ['Notifications', /#\/home\/notifications\//],
      ['Explore Rooms', /#\/explore\//],
      ['Ledger', /#\/home\/.*ledger/],
    ]) {
      await (name === 'Ledger' ? view.row(name) : view.link(name)).click();
      await page.waitForURL(address);
      await toTown.click();
      await page.getByTestId('space-room-list').waitFor();
      await home.click();
      await page.waitForURL(address);
    }
  });

  check(
    'a row says who is in its call, and hides the chat of the open one',
    { query: '?calls' },
    async (view) => {
      const { page } = view;
      await view.world('setCall', HARBOR, ADA, BRAM);
      const row = view.row('Harbor Plans 2 Live').or(page.getByRole('link', { name: /Harbor/ }));
      await eventually(async () => (await view.listed()).includes('Harbor Plans 2 Live'), true);
      await row.first().hover();
      await view.button('Room options').waitFor();
      await eventually(async () => (await row.first().innerText()).includes('Live'), false);
      assert.match(await row.first().innerText(), /2/);

      // The room of a call has its chat beside it, shown from its row.
      const deck = page.getByRole('link', { name: 'Voice Deck' });
      await deck.click();
      const chat = page.locator('[data-room-id="!deck:example.org"]').getByLabel('Show chat');
      await chat.waitFor();
      const other = (await chat.getAttribute('aria-pressed')) === 'true' ? 'false' : 'true';
      await chat.click();
      await eventually(() => chat.getAttribute('aria-pressed'), other);
      await away(view);
      await chat.waitFor({ state: 'detached' });
    }
  );

  check('on a phone, Back leads from any room to the list', { phone: true }, async (view) => {
    const { page } = view;
    const back = page.getByRole('button', { name: 'Back' }).first();
    await view.row('Attic').tap();
    await view.message('Boxes are upstairs').waitFor();
    // The list over the open room: the next room takes its place.
    await back.tap();
    await view.sees(view.row('Notices'));
    await view.row('Notices').tap();
    await view.message('Gates close at six').waitFor();
    await page.goBack();
    await page.waitForURL(/#\/home\/$/);
    await view.sees(view.row('Notices'));
    // A press that is held marks no words.
    const marks = await view.row('Attic').evaluate((one) => {
      const style = getComputedStyle(one);
      return style.userSelect || style.webkitUserSelect;
    });
    assert.equal(marks, 'none');
  });
});
