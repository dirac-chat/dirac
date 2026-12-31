// The lists of rooms (Home, a space with its sections) with much in them and
// while they change, in the whole app on the mock backend: every row is where
// it belongs, stays there while its data is sent again, and keeps its menu
// and the focus when others come and go around it.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { apart } from './support/pressTwice.mjs';
import {
  CRAFTS,
  GUILD,
  KILNS,
  LOOMS,
  OFFICE,
  ROBIN,
  idOf,
  inSpace,
  mutedRules,
  numbered,
  railTile as tileOf,
  roomsNamed,
  spaceOf,
  threeAccounts,
  unreadOn,
  withoutUnread,
} from './support/spaceTree.mjs';

const QUAYS = numbered('Quay', 40);
const PINS = numbered('Pin', 40);
const MUTES = numbered('Mute', 40);

/** A space with forty rooms pinned, forty muted and forty others. */
const fullSpace = [
  ['addRooms', roomsNamed([...QUAYS, ...PINS, ...MUTES])],
  [
    'setSpaces',
    [
      spaceOf(GUILD, [LOOMS, ...[...QUAYS, ...PINS, ...MUTES].map(idOf), CRAFTS]),
      spaceOf(CRAFTS, [KILNS, LOOMS]),
    ],
  ],
  ['setAccountData', 'm.push_rules', mutedRules(MUTES.map(idOf))],
  ['setAccountData', 'chat.dirac.pinned_rooms', { room_ids: PINS.map(idOf) }],
];

/** Home with sixty people, those with the lowest numbers wrote last. */
const manyPals = {
  world: [
    [
      'addRooms',
      numbered('Pal', 60).map((name, index) => ({
        ...roomsNamed([name])[0],
        isDirect: true,
        recencyTs: 1000 - index,
      })),
    ],
  ],
};

/** Dyes in Crafts in the Guild, and Looms in all three. */
const deep = {
  at: inSpace(GUILD),
  world: [
    ['addRooms', roomsNamed(['Dyes'], { isSpace: true })],
    ['addRooms', roomsNamed(['Indigo'])],
    [
      'setSpaces',
      [
        spaceOf(GUILD, [LOOMS, CRAFTS]),
        spaceOf(CRAFTS, [KILNS, LOOMS, idOf('Dyes')]),
        spaceOf(idOf('Dyes'), [idOf('Indigo'), LOOMS]),
      ],
    ],
  ],
};

/** A room made for calls, and one with a call beside its messages. */
const calls = {
  at: inSpace(GUILD),
  world: [
    [
      'addRooms',
      [
        {
          roomId: '!stage:example.org',
          name: 'Stage',
          roomType: 'org.matrix.msc3417.call',
          call: { participants: ['@ada:example.org', '@dov:example.org'] },
        },
        {
          roomId: '!talk:example.org',
          name: 'Talk',
          call: { participants: ['@ada:example.org'] },
        },
      ],
    ],
    ['setSpaces', [spaceOf(GUILD, [LOOMS, '!stage:example.org', '!talk:example.org'])]],
  ],
};

const thousands = [
  [
    'addRooms',
    Array.from({ length: 2000 }, (_, index) => {
      const name = `Quay ${String(index).padStart(4, '0')}`;
      return { roomId: idOf(name), name };
    }),
  ],
];

const ATTIC = '!attic:example.org';
const WING = '!wing:example.net';
const FLOOR = '!floor:example.net';

/** Two accounts with spaces in an order of their own, and a room pinned in each. */
const arranged = [
  ...threeAccounts,
  ['addRooms', roomsNamed(['Anchors'], { isSpace: true })],
  ['setAccountData', 'in.cinny.spaces', { sidebar: [GUILD, idOf('Anchors')] }, null, ROBIN],
  ['setAccountData', 'in.cinny.spaces', { sidebar: [WING, FLOOR] }, null, OFFICE],
  ['setAccountData', 'chat.dirac.pinned_rooms', { room_ids: ['!trail:example.org'] }, null, ROBIN],
  ['setAccountData', 'chat.dirac.pinned_rooms', { room_ids: ['!lunch:example.net'] }, null, OFFICE],
];

/** Rooms that are alike: the same name, the same time of the last message. */
const refreshed = {
  world: [
    ...threeAccounts,
    [
      'addRooms',
      [
        ...['01', '02', '03'].map((number) => ({
          roomId: `!twin${number}:example.org`,
          name: 'Twin',
        })),
        ...['01', '02', '03'].map((number) => ({
          roomId: `!pal${number}:example.org`,
          name: 'Pal',
          isDirect: true,
          recencyTs: 5,
        })),
        ...roomsNamed(['Sails', 'Boats', 'Anchors'], { isSpace: true }),
      ],
    ],
    ['unread', LOOMS, { messages: 2, mentions: 1 }],
  ],
};

/** The list of a space, or Home's. */
const listOf = (view) => view.page.getByTestId(/^(space|home)-room-list$/);

/** Opens or closes a section of the list; Browse Rooms beside it can have the same. */
const toggle = (view, name) => listOf(view).getByRole('button', { name, exact: true }).click();

/**
 * What a person sees of the list from its upper to its lower edge, with
 * "nothing" where more than a row's height is empty.
 */
const inView = (view) =>
  listOf(view).evaluate((list) => {
    const { top, bottom, left } = list.parentElement.getBoundingClientRect();
    const seen = [];
    let empty = 0;
    for (let y = top + 2; y < bottom - 2; y += 6) {
      const row = document.elementFromPoint(left + 70, y)?.closest('a, button');
      if (row && list.contains(row)) {
        empty = 0;
        const name = row.innerText.trim().split('\n')[0];
        if (seen.at(-1) !== name) seen.push(name);
      } else {
        empty += 6;
        if (empty > 54 && seen.at(-1) !== 'nothing') seen.push('nothing');
      }
    }
    return seen;
  });

/** The words of what has the focus. */
const focused = (page) => page.evaluate(() => document.activeElement.innerText.trim());

/** Turns the wheel over the list, and waits until it stands still again. */
const wheel = async (view, by) => {
  const from = await listOf(view).evaluate((list) => list.parentElement.scrollTop);
  await view.page.mouse.wheel(0, by);
  await listOf(view).evaluate(async (list, before) => {
    const scroll = list.parentElement;
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const until = performance.now() + 1000;
    while (scroll.scrollTop === before && performance.now() < until) await frame();
    for (let last = -1, same = 0; same < 3; last = scroll.scrollTop) {
      await frame();
      same = scroll.scrollTop === last ? same + 1 : 0;
    }
  }, from);
};

/** Scrolls the whole list down, and says what was seen in it on the way. */
const readThrough = async (view) => {
  const { x, y, width } = await listOf(view).boundingBox();
  await view.page.mouse.move(x + width / 2, Math.max(y, 0) + 300);
  const seen = [];
  for (let last = -1; ; ) {
    for (const name of await inView(view)) if (!seen.includes(name)) seen.push(name);
    const at = await listOf(view).evaluate((list) => {
      const scroll = list.parentElement;
      return scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 30
        ? -1
        : scroll.scrollTop;
    });
    if (at < 0 || at === last) return seen;
    last = at;
    await wheel(view, 400);
  }
};

await mainViewSuite((check) => {
  check(
    'every room of a full space is there, whatever stands above it',
    { at: inSpace(GUILD), world: fullSpace },
    async (view) => {
      await view.row('Pin 00').waitFor();
      assert.deepEqual(await readThrough(view), [
        'Browse Rooms',
        'Message Search',
        'PINNED',
        ...PINS,
        'ROOMS',
        'Looms',
        ...QUAYS,
        'CRAFTS',
        'Kilns',
        'MUTED',
        ...MUTES,
      ]);
    }
  );

  check(
    'a menu and the focus stay with their room while others come and go',
    { at: inSpace(GUILD), world: fullSpace.slice(0, 2) },
    async (view) => {
      const { page, over } = view;
      const leave = over.getByRole('button', { name: 'Leave Room' });
      await view.row('Quay 05').click({ button: 'right' });
      await leave.waitFor();
      await view.world('forget', idOf('Quay 00'));
      await view.row('Quay 00').waitFor({ state: 'detached' });
      await view.choose('Copy Link');
      await view.copies(`https://matrix.to/#/${idOf('Quay 05')}?via=example.org`);

      await view.row('Quay 07').focus();
      await view.world('forget', idOf('Quay 01'));
      await view.row('Quay 01').waitFor({ state: 'detached' });
      await eventually(() => focused(page), 'Quay 07');
    }
  );

  check(
    'a screen reader is told what is open and closed',
    { at: inSpace(GUILD), world: fullSpace.slice(2, 3) },
    async (view) => {
      const { page } = view;
      const told = (role, options) =>
        page
          .getByTestId(/^(space|home)-room-list$/)
          .getByRole(role, options)
          .evaluateAll((all) => all.map((one) => one.innerText.trim()));
      await toggle(view, 'Crafts');
      await eventually(() => told('button', { expanded: false }), ['CRAFTS']);
      assert.deepEqual(await told('button', { expanded: true }), ['ROOMS']);
      const current = async () => {
        const all = await page
          .locator('[aria-current]')
          .evaluateAll((open) => open.map((one) => one.ariaLabel ?? one.innerText.trim()));
        return all.map(withoutUnread);
      };
      await eventually(current, ['Makers Guild', 'Browse Rooms']);
      await view.openRoom('Looms');
      await eventually(current, ['Makers Guild', 'Looms']);
      await tileOf(view, 'Robin Vale: Home').click();
      await eventually(current, ['Robin Vale: Home']);
      await view.openRoom('Attic');
      await eventually(current, ['Robin Vale: Home', 'Attic']);
      await view.link('Invites').click();
      await eventually(current, ['Robin Vale: Home', 'Invites']);
      await view.button('People').click();
      await eventually(() => told('button', { expanded: false }), ['PEOPLE']);
      assert.deepEqual(await told('button', { expanded: true }), ['ROOMS']);
    }
  );

  check(
    'a room that is read stays when its space is left',
    {
      at: inSpace(GUILD, encodeURIComponent(LOOMS)),
      world: [
        ['addRooms', roomsNamed(['Weavers'], { isSpace: true })],
        ['setSpaces', [spaceOf(GUILD, [LOOMS]), spaceOf(idOf('Weavers'), [LOOMS])]],
      ],
    },
    async (view) => {
      const { page } = view;
      const box = page.getByRole('textbox', { name: 'Send a message...' });
      const address = () => page.evaluate(() => decodeURIComponent(window.location.hash));
      await box.fill('Not sent yet');
      // Left on another device: the room is in a second space still.
      await view.world('leaveSpace', GUILD);
      await view.button('Weavers').first().waitFor();
      await eventually(address, `#/${idOf('Weavers')}/${LOOMS}`);
      await eventually(() => box.innerText(), 'Not sent yet');
      const listed = await view.listed();
      assert.deepEqual(listed.slice(0, 4), ['Browse Rooms', 'Message Search', 'ROOMS', 'Looms']);
      // And now in none.
      await view.world('leaveSpace', idOf('Weavers'));
      await eventually(address, `#/home/${LOOMS}`);
      await eventually(() => box.innerText(), 'Not sent yet');
      await view.row('Looms').waitFor();
      await view.seesNot(view.button('Join', { exact: true }), 'a way into the space');
    }
  );

  check(
    'rooms and spaces are first shown where they belong',
    { world: [...arranged, ['holdPlaces']] },
    async (view) => {
      const { page } = view;
      // What each account shows, in every frame that shows something new.
      await page.evaluate(() => {
        window.placesSeen = { rail: [], list: [] };
        const seen = window.placesSeen;
        const look = () => {
          const rail = Array.from(document.querySelectorAll('[data-testid="account-group"]'))
            .flatMap((group) => Array.from(group.querySelectorAll('[data-id]')))
            .map((tile) => tile.dataset.id);
          const list = document.querySelector('[data-testid="home-room-list"]')?.innerText ?? '';
          if (list && seen.list.at(-1) !== list) seen.list.push(list);
          if (rail.length && seen.rail.at(-1) !== rail.join()) seen.rail.push(rail.join());
          requestAnimationFrame(look);
        };
        look();
      });
      const seen = (what) => page.evaluate((key) => window.placesSeen[key], what);
      // The rooms are there long before the rest.
      await page.waitForTimeout(400);
      await view.world('releasePlaces');
      await view.row('Trail Notes').waitFor();
      await eventually(
        async () => (await seen('rail')).at(-1),
        [GUILD, idOf('Anchors'), WING, FLOOR].join()
      );
      await page.waitForTimeout(200);
      assert.equal((await seen('list')).length, 1, (await seen('list')).join('\n---\n'));
      for (const rail of await seen('rail')) {
        assert.equal([GUILD, idOf('Anchors'), WING, FLOOR].join().startsWith(rail), true, rail);
      }
      // The same in the account one goes to.
      await page.evaluate(() => {
        window.placesSeen.list.length = 0;
      });
      await tileOf(view, 'Robin at Work: Home').click();
      await view.row('Lunch').waitFor();
      await page.waitForTimeout(200);
      const lists = (await seen('list')).filter((list) => list.includes('Lunch'));
      assert.equal(lists.length, 1, lists.join('\n---\n'));
      assert.match(lists[0], /PINNED\s+Lunch/);
    }
  );

  check('a space three deep, and a room in several of them', deep, async (view) => {
    const { page } = view;
    const [BROWSE, SEARCH] = ['Browse Rooms', 'Message Search'];
    const looms = page.getByTestId('space-room-list').getByRole('link', { name: 'Looms' });
    await eventually(
      () => view.listed(),
      [BROWSE, SEARCH, 'ROOMS', 'Looms', 'CRAFTS', 'Kilns', 'Looms', 'DYES', 'Indigo', 'Looms']
    );
    // Read in one place, it is the open one in all three.
    await looms.nth(1).click();
    await view.title.filter({ hasText: 'Looms' }).waitFor();
    assert.equal(await page.locator('[aria-current="page"]').count(), 3);
    await view.link('Browse Rooms').click();
    // A closed section keeps what is unread, and the space counts it once.
    await toggle(view, 'Dyes');
    await toggle(view, 'Crafts');
    await eventually(() => view.listed(), [BROWSE, SEARCH, 'ROOMS', 'Looms', 'CRAFTS', 'DYES']);
    await view.world('unread', LOOMS, { messages: 2 });
    await eventually(
      () => view.listed(),
      [BROWSE, SEARCH, 'ROOMS', 'Looms 2', 'CRAFTS', 'Looms 2', 'DYES', 'Looms 2']
    );
    await eventually(() => unreadOn(tileOf(view, 'Makers Guild')), '2 unread messages');
    // Closed sections, and the space, are as they were after a reload.
    await page.reload();
    await view.row('Looms').first().waitFor();
    assert.deepEqual(await view.listed(), [BROWSE, SEARCH, 'ROOMS', 'Looms', 'CRAFTS', 'DYES']);
    // The space in the middle is left: what is below it goes with it.
    await toggle(view, 'Crafts');
    await toggle(view, 'Dyes');
    await view.row('Indigo').waitFor();
    await view.world('leaveSpace', CRAFTS);
    await eventually(() => view.listed(), [BROWSE, SEARCH, 'ROOMS', 'Looms']);
    await tileOf(view, 'Dyes').waitFor();
  });

  check(
    'a closed section of pinned rooms keeps those with something unread',
    { world: [['setAccountData', 'chat.dirac.pinned_rooms', { room_ids: [ATTIC, LOOMS] }]] },
    async (view) => {
      for (const [place, name, roomId] of [
        ['Robin Vale: Home', 'Attic', ATTIC],
        ['Makers Guild', 'Looms', LOOMS],
      ]) {
        await tileOf(view, place).click();
        await view.button('Pinned').click();
        const pinned = async () => {
          const listed = await view.listed();
          return listed.slice(listed.indexOf('PINNED') + 1).slice(0, 1);
        };
        const next = place === 'Makers Guild' ? 'ROOMS' : 'PEOPLE';
        await eventually(pinned, [next], place);
        await view.world('unread', roomId, { messages: 2 });
        await eventually(pinned, [`${name} 2`], place);
        await view.world('unread', roomId, {});
        await eventually(pinned, [next], place);
      }
    }
  );

  check('counts come, go and are muted while one looks', {}, async (view) => {
    const { page } = view;
    const HARBOR = '!harbor:example.org';
    const garden = '!garden:example.org';
    const rooms = async () => {
      const listed = await view.listed();
      return listed.slice(listed.indexOf('ROOMS') + 1);
    };
    const others = ['Attic', 'Garden Club 2', 'Harbor Plans', 'Ledger 4', 'Notices', 'Trail Notes'];
    await eventually(rooms, others);
    const home = () => unreadOn(tileOf(view, 'Robin Vale: Home'));
    assert.equal(await home(), '6 unread messages, 1 mention');
    await view.world('unread', HARBOR, { messages: 120, mentions: 2 });
    await eventually(rooms, others.with(2, 'Harbor Plans 120'));
    await eventually(home, '126 unread messages, 3 mentions');
    // Muted on another device: it goes below the rest, and the backend counts
    // it no more.
    await view.world('setAccountData', 'm.push_rules', mutedRules([HARBOR]));
    await view.world('unread', HARBOR, { messages: 120, notifications: 0, muted: true });
    const rest = ['Attic', 'Garden Club 2', 'Ledger 4', 'Notices', 'Trail Notes'];
    await eventually(rooms, [...rest, 'MUTED', 'Harbor Plans']);
    await eventually(home, '6 unread messages, 1 mention');
    await view.world('setAccountData', 'm.push_rules', mutedRules([]));
    // Set to ignore its messages, it counts in its own row only.
    await view.world('unread', HARBOR, { messages: 120, local: true });
    await eventually(rooms, others.with(2, 'Harbor Plans 120'));
    await eventually(home, '6 unread messages, 1 mention');
    await view.world('unread', HARBOR, {});
    await view.world('unread', garden, {});
    await eventually(rooms, others.with(1, 'Garden Club'));
    await eventually(home, '4 unread messages, 1 mention');
    // Under the pointer a row shows its button instead of the count.
    await view.row('Ledger').hover();
    await eventually(rooms, others.with(1, 'Garden Club').with(3, 'Ledger'));
    await page.mouse.move(800, 400);
    await eventually(rooms, others.with(1, 'Garden Club'));
  });

  check('a call shows in its row, and takes nothing with it', calls, async (view) => {
    const { page } = view;
    const looms = page.getByTestId('space-room-list').getByRole('link');
    await eventually(
      () => view.listed(),
      ['Browse Rooms', 'Message Search', 'ROOMS', 'Looms', 'Stage 2 Live', 'Talk 1 Live']
    );
    const before = await looms.first().boundingBox();
    await view.world('setCall', '!talk:example.org');
    const five = ['a', 'b', 'c', 'd', 'e'].map((one) => `@${one}:example.org`);
    await view.world('setCall', LOOMS, ...five);
    await eventually(
      () => view.listed(),
      ['Browse Rooms', 'Message Search', 'ROOMS', 'Looms 5 Live', 'Stage 2 Live', 'Talk']
    );
    assert.deepEqual(await looms.first().boundingBox(), before);
  });

  check(
    'the keyboard comes back from every menu to where it was',
    { world: threeAccounts },
    async (view) => {
      const { page, over } = view;
      const { keyboard } = page;
      await view.row('Garden Club').waitFor();
      /** Opens the menu of what has the focus, by a key if named, and goes to its second entry. */
      const into = async (key) => {
        if (key) await keyboard.press(key);
        else await view.menuByKey();
        await over.getByRole('button').first().waitFor();
        await keyboard.press('ArrowDown');
        await keyboard.press('ArrowDown');
        await eventually(
          () => page.evaluate(() => !!document.activeElement?.closest('#portalContainer')),
          true
        );
      };
      const isFocused = (place) => place.evaluate((one) => one === document.activeElement);
      const back = async (place, what) => {
        await over.getByRole('button').first().waitFor({ state: 'detached' });
        await eventually(() => isFocused(place), true, what);
      };
      const menus = {
        'the open account': [tileOf(view, 'Robin Vale: Home')],
        'another account': [tileOf(view, 'Robin at Work: Home')],
        'its space': [tileOf(view, 'Second Floor')],
        'a space': [tileOf(view, 'Makers Guild')],
        Add: [tileOf(view, 'Add').first(), 'Enter'],
        Home: [view.button('Home options'), 'Enter'],
        'the section Rooms': [view.button('Add a room'), 'Enter'],
        'a person': [view.row('Ada Quill')],
        'a room': [view.row('Garden Club')],
      };
      for (const [what, [place, key]] of Object.entries(menus)) {
        await place.focus();
        await into(key);
        await keyboard.press('Escape');
        await back(place, what);
      }
      // The button of a row, which shows with the focus only.
      await keyboard.press('Tab');
      await into('Enter');
      await keyboard.press('Escape');
      await back(view.button('Room options'), 'the button of a room');
      // An entry that is pressed: the row stays, or stands in another section.
      const entry = async (name) => {
        await view.row('Garden Club').focus();
        await into();
        await over.getByRole('button', { name, exact: true }).focus();
        await keyboard.press('Enter');
        await back(view.row('Garden Club'), name);
      };
      await entry('Load media manually');
      await entry('Mark as Read');
      await entry('Pin Room');
      // What a menu opens has the focus, and gives it back.
      await into();
      await over.getByRole('button', { name: 'Room Settings' }).focus();
      await keyboard.press('Enter');
      const settings = page.getByTestId('settings');
      await settings.waitFor();
      const inside = () => settings.evaluate((element) => element.contains(document.activeElement));
      await eventually(inside, true, 'the settings have the focus');
      await settings.getByRole('heading', { name: 'Overview', exact: true }).waitFor();
      await keyboard.press('Escape');
      await settings.waitFor({ state: 'detached' });
      await back(view.row('Garden Club'), 'after the settings');
      await tileOf(view, 'Makers Guild').click();
      await view.button('Space options').focus();
      await into('Enter');
      await keyboard.press('Escape');
      await back(view.button('Space options'), 'the menu of the space');
      // The mouse leaves a row as it was, with its count.
      await tileOf(view, 'Robin Vale: Home').click();
      await view.row('Ledger').click({ button: 'right' });
      await view.choose('Copy Link');
      await page.mouse.move(800, 400);
      await eventually(async () => (await view.listed()).includes('Ledger 4'), true);
    }
  );

  check('the focus stays in sight when a room is left', {}, async (view) => {
    const { page, over } = view;
    const { keyboard } = page;
    const focusIsOn = (words) =>
      eventually(
        () => page.evaluate(() => document.activeElement?.textContent?.trim().slice(0, 40)),
        words
      );
    const leave = async (name) => {
      await view.row(name).focus();
      await view.menuByKey();
      await over.getByRole('button', { name: 'Leave Room' }).focus();
      await keyboard.press('Enter');
      const answer = over.getByRole('button', { name: 'Leave', exact: true });
      await answer.focus();
      // The second of two quick ones would not count.
      await apart(page);
      await keyboard.press('Enter');
      await answer.waitFor({ state: 'detached' });
      await view.row(name).waitFor({ state: 'detached' });
    };
    // The next room has its place, and at the end of the list the one before.
    await leave('Garden Club');
    await focusIsOn('Harbor Plans');
    await leave('Trail Notes');
    await focusIsOn('Notices');
    // The open one: the page that takes its place tells which it was.
    await keyboard.press('Enter');
    await view.title.filter({ hasText: 'Notices' }).waitFor();
    await leave('Notices');
    await focusIsOn('!notices:example.org');
    // Left on another device while one writes: Return does not join it again.
    await view.openRoom('Harbor Plans');
    await view.composer.click();
    await keyboard.type('On my w');
    await view.world('forget', '!harbor:example.org');
    await focusIsOn('#harbor:example.org');
    await keyboard.press('Enter');
    await page.waitForTimeout(150);
    assert.deepEqual(await view.asked('room.join'), []);
    // From there the keyboard reaches the topic, and then the way back in.
    await keyboard.press('Tab');
    await keyboard.press('Tab');
    await focusIsOn('Join');
  });

  /**
   * Leaves a room from its row's menu with keys, in a menu or a sheet; its row
   * goes before the homeserver answers.
   */
  const leaveByKeys = async (view, name, roomId, asked = 1) => {
    const { page } = view;
    await view.row(name).focus();
    await view.menuByKey();
    await page.getByRole('button', { name: 'Leave Room' }).focus();
    await page.keyboard.press('Enter');
    const answer = page.getByRole('button', { name: 'Leave', exact: true });
    await answer.focus();
    await apart(page);
    await view.world('hold', 'room.leave');
    await page.keyboard.press('Enter');
    await eventually(async () => (await view.asked('room.leave')).length, asked);
    await view.world('forget', roomId);
    // Not by its role: behind a sheet the list has none.
    const row = page.locator(`[data-room-list] [data-room-id="${roomId}"]`);
    await row.waitFor({ state: 'detached' });
    await view.world('release', 'room.leave');
    await answer.waitFor({ state: 'detached' });
  };
  const focusIsOn = (page, words) =>
    eventually(
      () => page.evaluate(() => document.activeElement?.textContent?.trim().slice(0, 40)),
      words
    );

  check('a room gone before its dialog hands the focus to the next', {}, async (view) => {
    const { page } = view;
    // Another row had the focus before.
    await view.row('Harbor Plans').focus();
    await leaveByKeys(view, 'Trail Notes', '!trail:example.org');
    await focusIsOn(page, 'Notices');
    // The open one: the page that takes its place has it.
    await page.keyboard.press('Enter');
    await view.title.filter({ hasText: 'Notices' }).waitFor();
    await leaveByKeys(view, 'Notices', '!notices:example.org', 2);
    await focusIsOn(page, '!notices:example.org');
  });

  check(
    'in a narrow window too a room that is gone hands the focus to the next',
    { screen: { viewport: { width: 390, height: 780 } } },
    async (view) => {
      const { page } = view;
      const rows = () =>
        page.evaluate(() =>
          Array.from(document.querySelectorAll('[data-room-list] [data-room-id]')).map((row) => [
            row.dataset.roomId,
            row.querySelector('a').innerText.split('\n')[0],
          ])
        );
      await view.row('Harbor Plans').focus();
      await leaveByKeys(view, 'Trail Notes', '!trail:example.org');
      await focusIsOn(page, 'Notices');
      // The last of the list: the one above it.
      const [above, last] = (await rows()).slice(-2);
      await view.row('Harbor Plans').focus();
      await leaveByKeys(view, last[1], last[0], 2);
      await focusIsOn(page, above[1]);
    }
  );

  check('what a menu cannot do it says', {}, async (view) => {
    const { page, over } = view;
    const menu = async (entry) => {
      await view.row('Garden Club').click({ button: 'right' });
      await view.choose(entry);
    };
    const toast = page.locator('[role="alert"], [role="status"]');
    await view.world('refuse', 'room.markRead', 'Not now');
    await menu('Mark as Read');
    await toast.filter({ hasText: /read/i }).first().waitFor();
    // The room keeps its count: nothing was read.
    await view.sees(view.row('Garden Club').filter({ hasText: '2' }), 'the count');
    await view.world('allow', 'room.markRead');
    await page.getByRole('button', { name: 'Retry' }).first().click();
    await eventually(async () => (await view.asked('room.markRead')).length, 2);
    await view.world('refuse', 'room.leave', 'You cannot leave');
    await menu('Leave Room');
    const leave = over.getByRole('button', { name: 'Leave', exact: true });
    await leave.click();
    await over.getByText('You cannot leave').waitFor();
    assert.equal(await view.row('Garden Club').count(), 1, 'the room');
    await view.world('allow', 'room.leave');
    await leave.click();
    await view.row('Garden Club').waitFor({ state: 'detached' });
  });

  check('two thousand rooms, and one', { world: thousands }, async (view) => {
    const { page } = view;
    const rows = listOf(view).getByRole('link');
    await view.row('Quay 0000').waitFor();
    const inReach = async () => {
      const count = await rows.count();
      assert.ok(count < 80, `${count} rows are drawn`);
    };
    await inReach();
    const { x, y } = await listOf(view).boundingBox();
    await page.mouse.move(x + 100, y + 300);
    // To the end, and every room on the way there is one, in its order.
    const met = new Set();
    for (let step = 0; step < 150; step += 1) {
      for (const name of await rows.allInnerTexts()) met.add(name.trim());
      if (met.has('Trail Notes')) break;
      await wheel(view, 800);
    }
    await page.mouse.wheel(0, 2000);
    await eventually(() => view.inSight(view.row('Trail Notes')), true);
    const quays = [...met].filter((name) => name.startsWith('Quay'));
    assert.equal(quays.length, 2000);
    assert.deepEqual(quays, [...quays].sort());
    await inReach();
    // One comes unread far above: what is looked at stays.
    const standing = await view.row('Trail Notes').boundingBox();
    await view.world('unread', idOf('Quay 0003'), { messages: 1 });
    await page.waitForTimeout(150);
    assert.deepEqual(await view.row('Trail Notes').boundingBox(), standing);
    await view.world('keepOnly', '!attic:example.org');
    await eventually(async () => (await view.listed()).slice(4), ['PEOPLE', 'ROOMS', 'Attic']);
  });

  check(
    'on a phone a space is a page with its rooms',
    { world: threeAccounts, phone: true },
    async (view) => {
      const { page } = view;
      await tileOf(view, 'Makers Guild').tap();
      await view.row('Looms').first().waitFor();
      await view.row('Looms').first().tap();
      await view.title.filter({ hasText: 'Looms' }).waitFor();
      await page.goBack();
      await eventually(() => view.inSight(view.row('Kilns')), true);
      await tileOf(view, 'Robin at Work: Home').tap();
      await eventually(() => view.inSight(view.row('Lunch')), true);
      await view.row('Lunch').tap();
      await view.title.filter({ hasText: 'Lunch' }).waitFor();
    }
  );

  check('nothing moves or goes when its data is sent again', refreshed, async (view) => {
    const { page } = view;
    // What stands in the rail and in the list, from top to bottom, by its ID.
    const standing = () =>
      page.evaluate(() =>
        Array.from(
          document.querySelectorAll(
            '[data-testid="rail-scroll"] button, [data-testid$="-room-list"] :is(a, button)'
          ),
          (one) => [one.dataset.id ?? one.getAttribute('href') ?? one.ariaLabel, one.innerText]
        )
      );
    for (const place of ['/home/!twin01:example.org', inSpace(GUILD)]) {
      await page.evaluate((at) => {
        window.location.hash = `#${at}`;
      }, place);
      await view
        .row(place.startsWith('/home') ? 'Pal' : 'Looms')
        .first()
        .waitFor();
      await page.waitForTimeout(400);
      const before = await standing();
      assert.ok(before.length > 20);
      // Every node that goes for a moment is a flicker.
      await page.evaluate(() => {
        window.gone = [];
        new MutationObserver((changes) =>
          changes.forEach(({ removedNodes }) =>
            removedNodes.forEach((node) => window.gone.push(node.textContent))
          )
        ).observe(document.getElementById('root'), { childList: true, subtree: true });
      });
      await view.world('interruptLists');
      await page.waitForTimeout(300);
      assert.deepEqual(await standing(), before, `${place}, waiting for them`);
      await view.world('resumeLists');
      await page.waitForTimeout(200);
      assert.deepEqual(await standing(), before, `${place}, the same`);
      await view.world('resendLists');
      await page.waitForTimeout(200);
      assert.deepEqual(await standing(), before, `${place}, in another order`);
      assert.deepEqual(await page.evaluate(() => window.gone.filter(Boolean)), [], 'taken away');
    }
  });

  check('a chat keeps its menu and the focus when someone writes in it', manyPals, async (view) => {
    const { page, over } = view;
    const leave = over.getByRole('button', { name: 'Leave Room' });
    const writes = (name) =>
      view.world('push', idOf(name), { id: `$${name}`, sender: '@dov:example.org', text: 'Up' });
    const scrollTo = async (name) => {
      const { x, y } = await listOf(view).boundingBox();
      await page.mouse.move(x + 100, Math.max(y, 0) + 300);
      await eventually(async () => {
        if (await view.inSight(view.row(name))) return true;
        await page.mouse.wheel(0, 200);
        await page.waitForTimeout(50);
        return false;
      }, true);
    };
    await view.row('Pal 00').waitFor();
    await scrollTo('Pal 40');
    await view.row('Pal 40').click({ button: 'right' });
    await leave.waitFor();
    // Its row goes to the top of the list, far out of sight.
    await writes('Pal 40');
    await eventually(async () => (await view.listed()).indexOf('Pal 40') < 6, true, 'on top');
    assert.equal(await leave.count(), 1, 'the menu');
    await view.choose('Copy Link');
    await view.copies(`https://matrix.to/#/${idOf('Pal 40')}?via=example.org`);

    await view.row('Pal 41').focus();
    await writes('Pal 41');
    await page.waitForTimeout(200);
    assert.equal(await focused(page).then((text) => text.endsWith('Pal 41')), true, 'the focus');
    // Return opens the room it is on.
    await page.keyboard.press('Enter');
    await eventually(() => view.title.innerText(), 'Pal 41');
  });
});
