// The lists of rooms (Home, a space with its sections) with much in them and
// while they change, in the whole app on the mock backend: every row is where
// it belongs, stays there while its data is sent again, and keeps its menu
// and the focus when others come and go around it.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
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
  roomsNamed,
  spaceOf,
  threeAccounts,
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

/** A button of the rail, by its whole name. */
const tileOf = (view, name) =>
  view.page.getByTestId('rail-scroll').getByRole('button', { name, exact: true });

/** The words of what has the focus. */
const focused = (page) => page.evaluate(() => document.activeElement.innerText.trim());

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
    await view.page.mouse.wheel(0, 400);
    await view.page.waitForTimeout(80);
  }
};

await mainViewSuite((check) => {
  check(
    'every room of a full space is there, whatever stands above it',
    { at: inSpace(GUILD), world: fullSpace },
    async (view) => {
      await view.row('Pin 00').waitFor();
      assert.deepEqual(await readThrough(view), [
        'Lobby',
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
      await view.button('Crafts').click();
      await eventually(() => told('button', { expanded: false }), ['CRAFTS']);
      assert.deepEqual(await told('button', { expanded: true }), ['ROOMS']);
      const current = () =>
        page
          .locator('[aria-current]')
          .evaluateAll((all) => all.map((one) => one.ariaLabel ?? one.innerText.trim()));
      await eventually(current, ['Makers Guild', 'Lobby']);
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
      assert.deepEqual(listed.slice(0, 4), ['Lobby', 'Message Search', 'ROOMS', 'Looms']);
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
