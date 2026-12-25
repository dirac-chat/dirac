// The rail at the left edge, in the whole app on the mock backend: accounts
// with their spaces and folders, what is unread in them, their menus, and
// what is dragged there.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { mxc, picture } from './support/mediaFiles.mjs';
import { fingerOn } from './support/touch.mjs';
import {
  CRAFTS,
  GUILD,
  KILNS,
  LOOMS,
  OFFICE,
  ROBIN,
  idOf,
  numbered,
  railTile as tile,
  roomsNamed,
  spaceOf,
  threeAccounts,
  unreadOn,
  withoutUnread,
} from './support/spaceTree.mjs';

const at = '/home/!harbor:example.org';
const TIDES = 'High tide is at noon';

/** Puts these spaces of an account, by default the one shown, in a folder "Fold". */
const folderOf = (content, account = ROBIN) => [
  'setAccountData',
  'in.cinny.spaces',
  { sidebar: [{ id: 'fold', name: 'Fold', content }] },
  null,
  account,
];

/** Four spaces of the open account, in no arrangement of its own, and two more accounts. */
const TREES = ['Alder', 'Birch', 'Cedar', 'Dogwood'];
const grove = [
  ['forget', GUILD],
  ['forget', CRAFTS],
  ...threeAccounts,
  ['addRooms', roomsNamed(TREES, { isSpace: true })],
  ['setSpaces', TREES.map((name) => spaceOf(idOf(name), []))],
];

const oddNames = [
  'A'.repeat(180),
  'The very long name of a space that nobody has ever shortened since it was made',
  'مرحبا بكم في غرفة الحديقة الكبيرة جدا والطويلة',
  '👩‍👩‍👧‍👦🏳️‍🌈🎉',
  'Z̷͓̈a̴͙͝l̵͈̆g̶̙̈o̸̦̓',
  'line one\nline two',
  ' ',
].flatMap((name, index) => [
  { roomId: `!odd${index}:example.org`, name },
  { roomId: `!oddspace${index}:example.org`, name, isSpace: true },
]);

/** The spaces and folders on the rail, from top to bottom. */
const listedTiles = async (view) => {
  const tiles = view.page.getByTestId('rail-scroll').locator('[data-id]');
  return (await tiles.evaluateAll((all) => all.map((one) => one.ariaLabel))).map(withoutUnread);
};

const without = (all, ...some) => all.filter((one) => !some.includes(one));

/** The accounts on the rail, from top to bottom. */
const groups = (view) =>
  view.page
    .getByTestId('account-group')
    .locator('button[aria-label*=": Home"]')
    .evaluateAll((all) => all.map((one) => one.ariaLabel?.replace(/: Home.*/, '')));

const middle = async (locator) => {
  const { x, y, width, height } = await locator.boundingBox();
  return { x: x + width / 2, y: y + height / 2 };
};

/** Drags a tile onto another by the mouse; `before` is done before it is let go. */
const drag = async (view, name, onto, where, before = async () => {}) => {
  const { mouse } = view.page;
  const from = await middle(tile(view, name));
  await mouse.move(from.x, from.y);
  await mouse.down();
  await mouse.move(from.x, from.y + 6, { steps: 3 });
  const { x, y, width, height } = await tile(view, onto).boundingBox();
  const down = { above: 2, middle: height / 2, below: height - 2 }[where];
  await mouse.move(x + width / 2, y + down, { steps: 8 });
  await view.page.waitForTimeout(60);
  await before();
  await mouse.up();
  // Nobody picks up the next one sooner.
  await view.page.waitForTimeout(200);
};

/** Presses an entry of the menu that a right click on a tile opens. */
const choose = async (view, name, entry) => {
  await tile(view, name).click({ button: 'right' });
  await view.choose(entry);
};

const refuseCopies = (view) =>
  view.page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error('Refused'));
    navigator.clipboard.write = () => Promise.reject(new Error('Refused'));
    document.execCommand = () => false;
  });

await mainViewSuite((check) => {
  check('the menu of a tile does what it says, and opens nothing', { at }, async (view) => {
    const { page, over } = view;
    await view.message(TIDES).waitFor();
    const here = page.url();
    await view.world('unread', LOOMS, { messages: 2 });
    await tile(view, 'Makers Guild').click({ button: 'right' });
    await over.getByRole('button', { name: 'Space Settings' }).waitFor();
    assert.deepEqual(await view.offered(), [
      'Mark as Read',
      'Pin',
      'Invite',
      'Copy Link',
      'Space Settings',
    ]);
    await view.choose('Mark as Read');
    await view.askedFor('rooms.markRead', { roomIds: [LOOMS, KILNS], private: false });
    await choose(view, 'Makers Guild', 'Pin');
    await page.locator('[data-pinned="true"]').waitFor();
    await choose(view, 'Makers Guild', 'Unpin');
    await page.locator('[data-pinned="true"]').waitFor({ state: 'detached' });
    await choose(view, 'Makers Guild', 'Copy Link');
    await view.copies(`https://matrix.to/#/${GUILD}?via=example.org`);
    await view.sees(view.message(TIDES), 'the room that was open');
    assert.equal(page.url(), here);
    // The picture's menu, from a page that is not Home.
    await tile(view, 'Makers Guild').click();
    await view.link('Browse Rooms').waitFor();
    const browse = page.url();
    await tile(view, 'Robin Vale: Home').click({ button: 'right' });
    await over.getByRole('button', { name: 'Mark Everything as Read' }).waitFor();
    assert.deepEqual(await view.offered(), ['Mark as Read', 'Mark Everything as Read']);
    await view.choose('Mark Everything as Read');
    await eventually(async () => (await view.asked('rooms.markRead')).length, 2);
    await page.waitForTimeout(200);
    assert.equal(page.url(), browse);
  });

  check(
    'a closed folder counts a room once that is in two of its spaces',
    {
      world: [
        ...threeAccounts,
        folderOf([GUILD, CRAFTS]),
        folderOf(['!floor:example.net', '!wing:example.net'], OFFICE),
      ],
    },
    async (view) => {
      const counts = (count) =>
        eventually(
          () => view.page.getByRole('button', { name: /^Fold\b/ }).allInnerTexts(),
          [`Ma\n\nCr${count}`, `Se\n\nWe${count}`]
        );
      await counts('');
      await view.world('unread', KILNS, { messages: 2, mentions: 1 });
      await view.world('unread', '!plans:example.net', { messages: 2 });
      await counts('\n\n2');
      await view.world('unread', KILNS, {});
      await view.world('unread', '!plans:example.net', {});
      await counts('');
    }
  );

  check(
    'a screen reader is told what is unread, and where',
    { world: threeAccounts },
    async (view) => {
      const { page } = view;
      const told = (locator, words) => eventually(() => unreadOn(locator), words);
      const guild = tile(view, 'Makers Guild');
      const floor = tile(view, 'Second Floor');
      const harbor = (words = '') =>
        page.getByRole('link', { name: `Harbor Plans${words}`, exact: true });
      await guild.waitFor();
      for (const one of [guild, floor]) await told(one, null);
      await harbor().waitFor();
      await view.world('unread', KILNS, { messages: 2 });
      await told(guild, '2 unread messages');
      await view.world('unread', KILNS, { messages: 3, mentions: 1 });
      await told(guild, '3 unread messages, 1 mention');
      await view.world('unread', '!plans:example.net', { messages: 1 });
      await told(floor, '1 unread message');
      await view.world('unread', '!harbor:example.org', { messages: 4 });
      await harbor(' 4 unread messages').waitFor();
      // With the two and the four that wait in other rooms.
      await told(tile(view, 'Robin Vale: Home'), '10 unread messages, 1 mention');
      // The focus takes the count off the row, not out of what is said.
      await harbor(' 4 unread messages').focus();
      await page.waitForTimeout(100);
      await view.sees(harbor(' 4 unread messages'), 'the row with its words');
      for (const id of [KILNS, '!plans:example.net', '!harbor:example.org'])
        await view.world('unread', id, {});
      for (const one of [guild, floor]) await told(one, null);
      await harbor().waitFor();
    }
  );

  check('spaces are dragged to where they are wanted', { world: grove }, async (view) => {
    const { page } = view;
    const start = ['Alder', 'Birch', 'Cedar', 'Dogwood', 'Second Floor', 'West Wing'];
    await eventually(() => listedTiles(view), start);
    await drag(view, 'Cedar', 'Alder', 'above');
    await eventually(() => listedTiles(view), ['Cedar', 'Alder', 'Birch', ...start.slice(3)]);
    await drag(view, 'Cedar', 'Birch', 'below');
    await eventually(() => listedTiles(view), ['Alder', 'Birch', 'Cedar', ...start.slice(3)]);
    // Given up: Escape, let go beside the rail, let go where it was, and in
    // another account, whose spaces are its own.
    await drag(view, 'Dogwood', 'Alder', 'above', async () => page.keyboard.press('Escape'));
    await drag(view, 'Dogwood', 'Alder', 'above', async () => page.mouse.move(800, 400));
    await drag(view, 'Dogwood', 'Dogwood', 'middle');
    await drag(view, 'Dogwood', 'West Wing', 'above');
    await page.waitForTimeout(200);
    assert.deepEqual(await listedTiles(view), start);
    // The lists are sent again while one holds it.
    await drag(view, 'Dogwood', 'Birch', 'above', async () => {
      await view.world('resendLists');
      await view.world('unread', LOOMS, { messages: 3 });
      await page.waitForTimeout(150);
    });
    const moved = ['Alder', 'Dogwood', 'Birch', 'Cedar', 'Second Floor', 'West Wing'];
    await eventually(() => listedTiles(view), moved);
    // One on another makes a folder; both are in it, and it opens nothing.
    await drag(view, 'Birch', 'Alder', 'middle');
    await tile(view, 'Alder, Birch').waitFor();
    await tile(view, 'Alder, Birch').click();
    await eventually(
      () => listedTiles(view),
      ['Close folder', 'Alder', 'Birch', ...without(moved, 'Alder', 'Birch')]
    );
    // Until it has slid open.
    await page.waitForTimeout(300);
    await drag(view, 'Birch', 'Cedar', 'below');
    await eventually(
      async () => (await listedTiles(view)).slice(0, 5),
      ['Close folder', 'Alder', 'Dogwood', 'Cedar', 'Birch']
    );
    await view.button('Close folder').click();
    await tile(view, 'Alder').waitFor();
    await eventually(
      () => listedTiles(view),
      ['Alder', 'Dogwood', 'Cedar', 'Birch', 'Second Floor', 'West Wing']
    );
    await eventually(() => page.evaluate(() => window.location.hash), '#/home/');
  });

  check(
    'a space let go right where the pointer came onto a tile',
    { world: grove },
    async (view) => {
      const { mouse } = view.page;
      await eventually(
        async () => (await listedTiles(view)).slice(0, 3),
        ['Alder', 'Birch', 'Cedar']
      );
      const from = await middle(tile(view, 'Cedar'));
      const { x, y } = await tile(view, 'Alder').boundingBox();
      await mouse.move(from.x, from.y);
      await mouse.down();
      await mouse.move(x + 16, y + 1);
      await view.page.waitForTimeout(60);
      await mouse.up();
      await eventually(
        async () => (await listedTiles(view)).slice(0, 3),
        ['Cedar', 'Alder', 'Birch']
      );
    }
  );

  check(
    'the keyboard alone moves tiles, opens them and their menus',
    { world: grove },
    async (view) => {
      const { page, over } = view;
      const { keyboard } = page;
      const focused = () => page.evaluate(() => document.activeElement?.ariaLabel);
      await tile(view, 'Robin Vale: Home').focus();
      const passed = [];
      for (let step = 0; step < 6; step += 1) {
        await keyboard.press('Tab');
        passed.push(await focused());
      }
      assert.deepEqual(passed, [
        'Alder',
        'Birch',
        'Cedar',
        'Dogwood',
        'Add',
        'Collapse Robin Vale',
      ]);
      await tile(view, 'Cedar').focus();
      await keyboard.press('Alt+ArrowUp');
      await keyboard.press('Alt+ArrowUp');
      await eventually(
        async () => (await listedTiles(view)).slice(0, 4),
        ['Cedar', 'Alder', 'Birch', 'Dogwood']
      );
      await eventually(focused, 'Cedar');
      // At the end of the line nothing moves.
      await keyboard.press('Alt+ArrowUp');
      await page.waitForTimeout(150);
      assert.equal((await listedTiles(view))[0], 'Cedar');
      await view.menuByKey();
      await over.getByRole('button', { name: 'Space Settings' }).waitFor();
      await keyboard.press('Escape');
      await eventually(() => over.getByRole('button').count(), 0);
      await eventually(focused, 'Cedar');
      await keyboard.press('Enter');
      await view.link('Browse Rooms').waitFor();
      // A whole account with its spaces, too.
      await tile(view, 'Robin at Work: Home').focus();
      await keyboard.press('Alt+ArrowUp');
      await eventually(() => groups(view), ['Robin at Work', 'Robin Vale', 'Rowing Club']);
      await eventually(focused, 'Robin at Work: Home');
      await view.link('Browse Rooms').waitFor();
    }
  );

  check(
    'three accounts are collapsed, dragged and gone to',
    { world: threeAccounts },
    async (view) => {
      const { page } = view;
      await tile(view, 'West Wing').waitFor();
      await choose(view, 'West Wing', 'Pin');
      await view.button('Collapse Robin at Work').click();
      // Only what is pinned stays; what waits in the rest is counted on the picture.
      await view.sees(tile(view, 'West Wing'), 'the pinned space');
      await view.seesNot(tile(view, 'Second Floor'), 'the other space');
      await view.world('unread', '!lunch:example.net', { messages: 2 });
      const work = tile(view, 'Robin at Work: Home');
      await eventually(() => unreadOn(work), '2 unread messages');
      // By its picture, onto the line above the first.
      const from = await middle(work);
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(from.x, from.y - 10, { steps: 3 });
      const gap = await page.getByTestId('account-drop-gap').first().boundingBox();
      await page.mouse.move(gap.x + gap.width / 2, gap.y + gap.height / 2, { steps: 8 });
      await page.waitForTimeout(80);
      await page.mouse.up();
      await eventually(() => groups(view), ['Robin at Work', 'Robin Vale', 'Rowing Club']);
      // Going there changes what stands beside the rail, nothing on it.
      const tiles = await listedTiles(view);
      await work.click();
      await view.row('Lunch').waitFor();
      assert.deepEqual(await listedTiles(view), tiles);
      assert.deepEqual(await groups(view), ['Robin at Work', 'Robin Vale', 'Rowing Club']);
      await tile(view, 'Makers Guild').click();
      await view.row('Looms').waitFor();
      await page.reload();
      await view.row('Looms').waitFor();
      await view.sees(view.button('Expand Robin at Work'), 'the account still collapsed');
      await view.button('Expand Robin at Work').click();
      await view.sees(tile(view, 'Second Floor'), 'the other space');
    }
  );

  check(
    'a folder goes into another, its spaces change places, and it keeps open',
    {
      world: [
        ...grove,
        [
          'setAccountData',
          'in.cinny.spaces',
          {
            sidebar: [
              { id: 'one', name: 'One', content: [idOf('Alder'), idOf('Birch')] },
              idOf('Cedar'),
              { id: 'two', name: 'Two', content: [idOf('Dogwood')] },
            ],
          },
          null,
          ROBIN,
        ],
      ],
    },
    async (view) => {
      const { page } = view;
      const own = async () => without(await listedTiles(view), 'Second Floor', 'West Wing');
      await tile(view, 'Two').waitFor();
      // Two folders and a space, which goes into one of them.
      await drag(view, 'Cedar', 'Two', 'middle');
      await eventually(own, ['One', 'Two']);
      await drag(view, 'Two', 'One', 'middle');
      await eventually(own, ['One']);
      await tile(view, 'One').click();
      await eventually(own, ['Close folder', 'Alder', 'Birch', 'Dogwood', 'Cedar']);
      await page.waitForTimeout(300);
      await drag(view, 'Cedar', 'Alder', 'above');
      await eventually(own, ['Close folder', 'Cedar', 'Alder', 'Birch', 'Dogwood']);
      await tile(view, 'Dogwood').focus();
      await page.keyboard.press('Alt+ArrowUp');
      await eventually(own, ['Close folder', 'Cedar', 'Alder', 'Dogwood', 'Birch']);
      await page.reload();
      await eventually(async () => (await own())[0], 'Close folder', 'open after a reload');
    }
  );

  const twoFolders = {
    world: [
      ...grove,
      [
        'setAccountData',
        'in.cinny.spaces',
        {
          sidebar: [
            idOf('Alder'),
            { id: 'one', name: 'One', content: [idOf('Birch')] },
            { id: 'two', name: 'Two', content: [idOf('Cedar'), idOf('Dogwood')] },
          ],
        },
        null,
        ROBIN,
      ],
    ],
  };

  check('a folder dropped on a space makes a new one with it', twoFolders, async (view) => {
    const own = async () => without(await listedTiles(view), 'Second Floor', 'West Wing');
    await tile(view, 'Two').waitFor();
    await drag(view, 'Two', 'Alder', 'middle');
    await eventually(own, ['Alder, Cedar, Dogwood', 'One']);
    // Only what lies under the pointer is meant: between two tiles nothing is.
    await view.world('setAccountData', 'in.cinny.spaces', { sidebar: [] }, null, ROBIN);
    await eventually(own, TREES);
    // They slide to where they belong.
    await view.page.waitForTimeout(400);
    const { x, y } = await tile(view, 'Cedar').boundingBox();
    const marks = view.page.locator(
      ['above', 'below', 'child'].map((kind) => `[data-drop-${kind}="true"]`).join()
    );
    await drag(view, 'Alder', 'Cedar', 'above', async () => {
      // Nearer to the tile than the line, which is a part of it.
      await view.page.mouse.move(x + 21, y - 2);
      await eventually(() => marks.count(), 0);
    });
    await view.page.waitForTimeout(200);
    assert.deepEqual(await own(), TREES);
  });

  check(
    'an open folder is dropped beside at its edges, and its spaces out of it',
    twoFolders,
    async (view) => {
      const { page } = view;
      const { mouse } = page;
      const own = async () => without(await listedTiles(view), 'Second Floor', 'West Wing');
      const frame = page.locator('[data-folder-id="two"][data-state="Open"]');
      const toEdge = (down) => async () => {
        const { x, y, width, height } = await frame.boundingBox();
        await mouse.move(x + width / 2, down ? y + height - 2 : y - 2);
        await page.waitForTimeout(80);
        const shows = down ? 'data-drop-below' : 'data-drop-above';
        assert.equal(await frame.getAttribute(shows), 'true', shows);
      };
      await tile(view, 'Two').click();
      await eventually(own, ['Alder', 'One', 'Close folder', 'Cedar', 'Dogwood']);
      await page.waitForTimeout(300);
      await drag(view, 'Alder', 'One', 'above', toEdge(true));
      await eventually(own, ['One', 'Close folder', 'Cedar', 'Dogwood', 'Alder']);
      await drag(view, 'Dogwood', 'One', 'below', toEdge(false));
      await eventually(own, ['One', 'Dogwood', 'Close folder', 'Cedar', 'Alder']);
      // The button that closes it is no place to drop on.
      const { x, y } = await view.button('Close folder').boundingBox();
      await drag(view, 'Alder', 'Dogwood', 'middle', async () => {
        await mouse.move(x + 10, y + 16);
        // Until the browser has told the page of it.
        await page.waitForTimeout(80);
      });
      await page.waitForTimeout(200);
      assert.deepEqual(await own(), ['One', 'Dogwood', 'Close folder', 'Cedar', 'Alder']);
    }
  );

  check(
    'the keyboard moves a space into an open folder, through it and out again',
    twoFolders,
    async (view) => {
      const { page } = view;
      const own = async () => without(await listedTiles(view), 'Second Floor', 'West Wing');
      await tile(view, 'Two').click();
      await tile(view, 'Dogwood').waitFor();
      await tile(view, 'Alder').focus();
      for (const now of [
        ['One', 'Alder', 'Close folder', 'Cedar', 'Dogwood'],
        ['One', 'Close folder', 'Cedar', 'Alder', 'Dogwood'],
        ['One', 'Close folder', 'Cedar', 'Dogwood', 'Alder'],
      ]) {
        await page.keyboard.press('Alt+ArrowDown');
        await eventually(own, now);
        await eventually(() => page.evaluate(() => document.activeElement?.ariaLabel), 'Alder');
      }
    }
  );

  check(
    'the people to invite to a space are asked for over its menu',
    { world: threeAccounts },
    async (view) => {
      const { page, over } = view;
      const invite = over.getByRole('button', { name: 'Invite', exact: true }).first();
      await choose(view, 'Makers Guild', 'Invite');
      const box = page.getByRole('dialog');
      await box.waitFor();
      assert.equal(await invite.getAttribute('aria-pressed'), 'true');
      await page.keyboard.press('Escape');
      await box.waitFor({ state: 'detached' });
      await view.sees(invite, 'the menu it was asked from');
      await page.keyboard.press('Escape');
      await invite.waitFor({ state: 'detached' });
    }
  );

  check(
    'the menu of the open account leaves its direct chats when it marks as read',
    {
      world: [
        ['unread', '!ledger:example.org', { messages: 4 }],
        ['unread', '!ada:example.org', { messages: 1200 }],
      ],
    },
    async (view) => {
      const home = tile(view, 'Robin Vale: Home');
      await eventually(async () => (await home.innerText()).split('\n').at(-1), '1.2K');
      await choose(view, 'Robin Vale: Home', 'Mark as Read');
      await eventually(async () => (await view.asked('rooms.markRead')).length, 1);
      const [{ roomIds }] = await view.asked('rooms.markRead');
      assert.ok(roomIds.includes('!ledger:example.org'));
      assert.ok(!roomIds.includes('!ada:example.org'));
    }
  );

  check(
    'a tile opens its place, not a room there that was left meanwhile',
    { world: threeAccounts },
    async (view) => {
      const { page } = view;
      await tile(view, 'Makers Guild').click();
      await view.row('Looms').click();
      await view.sees(view.title, 'the room');
      await tile(view, 'Robin Vale: Home').click();
      await view.row('Attic').click();
      await tile(view, 'Makers Guild').click();
      await eventually(() => page.evaluate(() => window.location.hash.includes('looms')), true);
      await view.world('forget', '!attic:example.org');
      await tile(view, 'Robin Vale: Home').click();
      await eventually(() => page.evaluate(() => window.location.hash), '#/home/');
    }
  );

  const notSaved = 'The new order could not be saved. Try again.';
  /** How often the page says it: in a notice, and to a screen reader. */
  const told = async (page, words = notSaved) => [
    await page.getByRole('button', { name: 'Dismiss' }).count(),
    await page.getByRole('status').filter({ hasText: words }).count(),
  ];

  check(
    'an order of the spaces that is refused goes back, and it says so',
    {
      world: [
        ...grove,
        ['setSpaces', [spaceOf(idOf('Alder'), [idOf('Birch')])]],
        folderOf([idOf('Birch'), idOf('Cedar')]),
      ],
    },
    async (view) => {
      const { page } = view;
      const own = async () => without(await listedTiles(view), 'Second Floor', 'West Wing');
      const start = ['Fold', 'Alder', 'Dogwood'];
      await eventually(own, start);
      await view.world('refuse', 'account.arrange', 'Not now');
      await drag(view, 'Dogwood', 'Alder', 'above');
      await eventually(() => told(page), [1, 1], 'after the drag');
      await eventually(own, start);
      await page.getByRole('button', { name: 'Dismiss' }).click();
      await eventually(() => told(page), [0, 0], 'put away');
      await tile(view, 'Dogwood').focus();
      await page.keyboard.press('Alt+ArrowUp');
      await eventually(() => told(page), [1, 1], 'after the keys');
      await eventually(own, start);
      // A space within another leaves the rail, or it says that it did not.
      const kept = 'The space could not be removed from the sidebar. Try again.';
      await tile(view, 'Fold').click();
      await page.waitForTimeout(300);
      await choose(view, 'Birch', 'Remove from Sidebar');
      await eventually(() => told(page, kept), [1, 1], 'after the menu');
      await eventually(own, ['Close folder', 'Birch', 'Cedar', 'Alder', 'Dogwood']);
      await view.world('allow', 'account.arrange');
      await choose(view, 'Birch', 'Remove from Sidebar');
      await eventually(own, ['Close folder', 'Cedar', 'Alder', 'Dogwood']);
      await eventually(() => told(page, kept), [0, 0], 'after it is gone');
    }
  );

  check(
    'what else changes while an order is saved never shows the old one',
    { world: grove },
    async (view) => {
      const { page } = view;
      const four = async () => (await listedTiles(view)).slice(0, 4);
      await tile(view, 'Dogwood').waitFor();
      await view.world('hold', 'account.arrange');
      await tile(view, 'Alder').focus();
      await page.keyboard.press('Alt+ArrowDown');
      await page.keyboard.press('Alt+ArrowDown');
      const moved = ['Birch', 'Cedar', 'Alder', 'Dogwood'];
      await eventually(four, moved);
      // From here on every order that stands there is written down.
      await page.evaluate(() => {
        const rail = document.querySelector('[data-testid="rail-scroll"]');
        const names = () => Array.from(rail.querySelectorAll('[data-id]'), (one) => one.ariaLabel);
        window.ordersSeen = [];
        new MutationObserver(() => {
          const now = names().filter((name) => ['Alder', 'Birch', 'Cedar'].includes(name));
          window.ordersSeen.push(now.join());
        }).observe(rail, { childList: true, subtree: true });
      });
      // Another device puts the last one first, and a list is sent again.
      await view.world(
        'setAccountData',
        'in.cinny.spaces',
        { sidebar: ['Dogwood', 'Alder', 'Birch', 'Cedar'].map(idOf) },
        null,
        ROBIN
      );
      const both = ['Dogwood', 'Birch', 'Cedar', 'Alder'];
      await eventually(four, both);
      await view.world('resendLists');
      await view.world('release', 'account.arrange');
      await page.waitForTimeout(300);
      assert.deepEqual(await four(), both);
      const seen = await page.evaluate(() => window.ordersSeen);
      assert.deepEqual(without(seen, 'Birch,Cedar,Alder'), []);
      // What comes after it is saved shows as it is.
      const others = ['Cedar', 'Dogwood', 'Alder', 'Birch'];
      await view.world(
        'setAccountData',
        'in.cinny.spaces',
        { sidebar: others.map(idOf) },
        null,
        ROBIN
      );
      await eventually(four, others);
    }
  );

  check(
    'the rail stays where it is scrolled to when another account opens',
    {
      world: [...threeAccounts, ['addRooms', roomsNamed(numbered('Pier', 30), { isSpace: true })]],
    },
    async (view) => {
      const scroller = view.page.getByTestId('rail-scroll');
      const scrolled = () => scroller.evaluate((one) => Math.round(one.scrollTop));
      const work = tile(view, 'Robin at Work: Home');
      await tile(view, 'Pier 29').waitFor();
      // At first a new rail stays where the last one was, unless the user moves it.
      await view.page.waitForTimeout(1100);
      await work.scrollIntoViewIfNeeded();
      const before = await scrolled();
      assert.ok(before > 300, `scrolled to ${before}`);
      await work.click();
      await view.row('Lunch').waitFor();
      await view.page.waitForTimeout(200);
      assert.equal(await scrolled(), before);
    }
  );

  check(
    'one "+" of a phone adds to the account that is chosen in it',
    { world: threeAccounts, phone: true },
    async (view) => {
      const { page } = view;
      await tile(view, 'West Wing').waitFor();
      const add = page.getByTestId('create-tab');
      // Firefox cannot be told that it is on a phone: there every account keeps its own.
      if (page.context().browser().browserType().name() === 'firefox') return;
      assert.equal(await add.count(), 1);
      await add.tap();
      const card = page.getByTestId('add-to-account');
      await card.getByText('Add to Robin Vale').waitFor();
      await page.getByTestId('add-account-tab').waitFor();
      assert.deepEqual(
        await card
          .getByRole('radio')
          .evaluateAll((all) => all.map((one) => [one.ariaLabel, one.ariaChecked])),
        [
          ['Robin Vale', 'true'],
          ['Robin at Work', 'false'],
          ['Rowing Club', 'false'],
        ]
      );
      await card.getByRole('radio', { name: 'Robin at Work' }).tap();
      await card.getByText('Add to Robin at Work').waitFor();
      await card.getByRole('button', { name: 'Create Space' }).tap();
      await card.waitFor({ state: 'detached' });
      const box = page.getByRole('dialog').filter({ hasText: 'Create a space' });
      await box.waitFor();
      // Under the box that account is the open one now.
      await box.getByRole('button', { name: 'Cancel' }).tap();
      await view.row('Lunch').waitFor();
    }
  );

  check(
    'an order of the accounts that is refused goes back, and it says so',
    { world: threeAccounts },
    async (view) => {
      const { page } = view;
      const old = ['Robin Vale', 'Robin at Work', 'Rowing Club'];
      const work = tile(view, 'Robin at Work: Home');
      await tile(view, 'West Wing').waitFor();
      assert.deepEqual(await groups(view), old);
      await view.world('refuse', 'accounts.reorder', 'Not now');
      const from = await middle(work);
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(from.x, from.y - 10, { steps: 3 });
      const gap = await page.getByTestId('account-drop-gap').first().boundingBox();
      await page.mouse.move(gap.x + gap.width / 2, gap.y + gap.height / 2, { steps: 8 });
      await page.waitForTimeout(80);
      await page.mouse.up();
      await eventually(() => told(page), [1, 1], 'after the drag');
      await eventually(() => groups(view), old);
      await page.getByRole('button', { name: 'Dismiss' }).click();
      await eventually(() => told(page), [0, 0], 'put away');
      // By the keyboard too, and each time anew.
      await work.focus();
      await page.keyboard.press('Alt+ArrowUp');
      await eventually(() => told(page), [1, 1], 'after the keys');
      await eventually(() => groups(view), old);
      // Once an order is saved nothing says otherwise.
      await view.world('allow', 'accounts.reorder');
      await work.focus();
      await page.keyboard.press('Alt+ArrowUp');
      await eventually(() => groups(view), ['Robin at Work', 'Robin Vale', 'Rowing Club']);
      await eventually(() => told(page), [0, 0], 'after a saved order');
    }
  );

  check(
    'the sheet for the order of accounts says it by itself when one is refused',
    { world: threeAccounts, phone: true },
    async (view) => {
      const { page } = view;
      await view.world('refuse', 'accounts.reorder', 'Not now');
      await tile(view, 'Robin at Work: Home').waitFor();
      const at0 = await middle(tile(view, 'Robin at Work: Home'));
      const touch = await fingerOn(page);
      await touch('touchStart', [at0.x, at0.y]);
      await page.locator('[data-drag-source="true"]').first().waitFor();
      await touch('touchEnd');
      await page.getByRole('button', { name: 'Reorder Accounts' }).tap();
      const sheet = page.getByTestId('reorder-accounts');
      await sheet.getByRole('button', { name: /^Move Robin at Work/ }).focus();
      await page.keyboard.press('ArrowUp');
      await sheet.getByRole('alert').filter({ hasText: notSaved }).waitFor();
      assert.deepEqual(await told(page), [0, 0], 'beside the sheet');
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'detached' });
      await page.waitForTimeout(100);
      assert.deepEqual(await told(page), [0, 0], 'after the sheet');
    }
  );

  const styleOf = (locator) =>
    locator.evaluate((one) => {
      const { cursor, transform } = getComputedStyle(one);
      return { cursor, moved: transform !== 'none' };
    });

  check('a tile answers the mouse by moving, not with a hand', { world: grove }, async (view) => {
    const alder = tile(view, 'Alder');
    await alder.hover();
    await eventually(() => styleOf(alder), { cursor: 'default', moved: true });
    const { cursor } = await styleOf(view.page.getByTestId('create-tab').first());
    assert.equal(cursor, 'pointer');
  });

  check(
    'the tile a finger was on last stays in its row',
    { world: grove, phone: true },
    async (view) => {
      const alder = tile(view, 'Alder');
      await alder.hover();
      // Not every browser can be told that it is on a phone, where nothing hovers.
      const moved = await view.page.evaluate(() => matchMedia('(any-hover: hover)').matches);
      await eventually(async () => (await styleOf(alder)).moved, moved);
    }
  );

  check(
    'a finger keeps the space it holds while a picture of it comes',
    { world: grove, phone: true, pictures: { cedar: picture(32, 32) } },
    async (view) => {
      const { page } = view;
      const cedar = tile(view, 'Cedar');
      await cedar.waitFor();
      const touch = await fingerOn(page);
      const { x, y } = await middle(cedar);
      await touch('touchStart', [x, y]);
      await cedar.and(page.locator('[data-drag-source="true"]')).waitFor();
      const pictured = { isSpace: true, avatarUrl: mxc('cedar') };
      await view.world('addRooms', roomsNamed(['Cedar'], pictured));
      await cedar.locator('img').waitFor({ state: 'attached' });
      const { y: top } = await tile(view, 'Alder').boundingBox();
      for (let step = 1; step <= 6; step += 1) {
        await touch('touchMove', [x, y + ((top + 3 - y) * step) / 6]);
        await page.waitForTimeout(16);
      }
      await page.waitForTimeout(80);
      await touch('touchEnd');
      const first = async () => (await listedTiles(view)).slice(0, 4);
      await eventually(first, ['Cedar', 'Alder', 'Birch', 'Dogwood']);
    }
  );

  check(
    'a finger opens, moves and lets go of a space',
    { world: grove, phone: true },
    async (view) => {
      const { page } = view;
      const touch = await fingerOn(page);
      const hold = async (name) => {
        const at0 = await middle(tile(view, name));
        await touch('touchStart', [at0.x, at0.y]);
        await page.locator('[data-drag-source="true"]').waitFor();
        return at0;
      };
      const carry = async (name, onto) => {
        const { x, y } = await hold(name);
        const box = await tile(view, onto).boundingBox();
        for (let step = 1; step <= 8; step += 1) {
          await touch('touchMove', [x, y + ((box.y + 3 - y) * step) / 8]);
          await page.waitForTimeout(16);
        }
        await page.waitForTimeout(80);
      };
      const four = async () => (await listedTiles(view)).slice(0, 4);
      await tile(view, 'Dogwood').waitFor();
      await carry('Dogwood', 'Birch');
      await touch('touchEnd');
      await eventually(four, ['Alder', 'Dogwood', 'Birch', 'Cedar']);
      // The system takes the finger away: it goes back.
      await carry('Cedar', 'Alder');
      await touch('touchCancel');
      await page.locator('[data-drag-source="true"]').waitFor({ state: 'detached' });
      assert.deepEqual(await four(), ['Alder', 'Dogwood', 'Birch', 'Cedar']);
      // Held and let go in place, it opens its menu, not the space.
      await hold('Cedar');
      await touch('touchEnd');
      const sheet = page.getByRole('dialog', { name: 'Menu' });
      await sheet.getByRole('button', { name: 'Space Settings' }).waitFor();
      assert.equal(await page.evaluate(() => window.location.hash), '#/home/');
      await sheet.getByRole('button', { name: 'Pin', exact: true }).click();
      await page.locator('[data-pinned="true"]').waitFor();
      await sheet.waitFor({ state: 'detached' });
      await tile(view, 'Cedar').tap();
      await view.link('Browse Rooms').waitFor();
    }
  );

  check(
    'long and odd names fit at every width, in both themes',
    { world: [...threeAccounts, ['addRooms', oddNames]] },
    async (view) => {
      const { page } = view;
      await tile(view, 'Makers Guild').waitFor();
      for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme });
        for (const width of [320, 390, 600, 768, 1024, 1280, 1920]) {
          await page.setViewportSize({ width, height: 800 });
          await page.waitForTimeout(120);
          // The layout follows the window a frame later.
          await page.waitForFunction(
            () => document.documentElement.scrollWidth <= window.innerWidth
          );
          const found = await page.evaluate(() => {
            const box = (one) => one.getBoundingClientRect();
            const rail = document.querySelector('[data-testid="rail-scroll"]');
            const list = document.querySelector('[data-testid="home-room-list"]');
            const rows = Array.from(list?.querySelectorAll('a[href*="/home/!"]') ?? []);
            const tiles = Array.from(rail.querySelectorAll('[data-id]'));
            return {
              wide: document.documentElement.scrollWidth - window.innerWidth,
              heights: Array.from(new Set(rows.map((row) => Math.round(box(row).height)))),
              out: rows.filter((row) => box(row).right > box(list).right).length,
              tileWidths: Array.from(new Set(tiles.map((one) => Math.round(box(one).width)))),
              rows: rows.length,
            };
          });
          const where = `${colorScheme}, ${width} wide`;
          assert.equal(found.wide, 0, where);
          assert.equal(found.out, 0, where);
          assert.equal(found.tileWidths.length, 1, where);
          assert.equal(found.heights.length <= 1, true, `${where}: ${found.heights}`);
        }
      }
    }
  );

  check(
    'the link to a space is copied, or it says that it was not',
    { at: `/${encodeURIComponent(GUILD)}/lobby/`, world: threeAccounts },
    async (view) => {
      const { page, over } = view;
      const refusal = page.getByText('Could not copy the link to the space.').first();
      const fromHeader = async () => {
        await view.button('Space options').click();
        await view.choose('Copy Link');
      };
      const ways = [
        { spaceId: GUILD, copy: () => choose(view, 'Makers Guild', 'Copy Link') },
        { spaceId: '!floor:example.net', copy: () => choose(view, 'Second Floor', 'Copy Link') },
        { spaceId: GUILD, copy: fromHeader },
      ];
      for (const { spaceId, copy } of ways) {
        await copy();
        await view.copies(`https://matrix.to/#/${spaceId}?via=example.org`);
        await over.getByRole('button', { name: 'Copy Link' }).waitFor({ state: 'detached' });
      }
      await refuseCopies(view);
      for (const { copy } of ways) {
        await copy();
        await refusal.waitFor();
        await view.button('Dismiss').click();
        await refusal.waitFor({ state: 'detached' });
      }
      // A room of the list says it too, with no room open.
      await view.world('refuse', 'room.via');
      await tile(view, 'Robin Vale: Home').click();
      await view.row('Attic').click({ button: 'right' });
      await view.choose('Copy Link');
      await page.getByText('Could not copy the link to the room.').first().waitFor();
      await view.button('Retry').waitFor();
    }
  );
});
