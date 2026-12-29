// The room list of the whole app, on the mock backend: its sections and their
// order, unread counts, what a room's menu does, pinned and muted rooms,
// invites, finding a room, and the list of a space.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const DOV = '@dov:example.org';
const ATTIC = '!attic:example.org';
const GARDEN = '!garden:example.org';
const HARBOR = '!harbor:example.org';
const LEDGER = '!ledger:example.org';
const NOTICES = '!notices:example.org';
const TRAIL = '!trail:example.org';
const PAGES = ['Notifications', 'Invites', 'Message Search', 'Explore Rooms'];
const PEOPLE = ['PEOPLE', 'Ada Quill', 'Dov Ashby'];
const HOME = [
  ...PAGES,
  ...PEOPLE,
  'ROOMS',
  'Attic',
  'Garden Club 2',
  'Harbor Plans',
  'Ledger 4',
  'Notices',
  'Trail Notes',
];
const readAll = { private: false, mainOnly: false, keepMarkedUnread: false };

/** Waits until the list shows exactly these rows. */
const lists = (view, rows, what = 'the room list') => eventually(() => view.listed(), rows, what);

/** Takes the pointer off the list: a row shows no count under it. */
const away = (view) => view.page.mouse.move(700, 5);

await mainViewSuite((check) => {
  check('rooms stand in their sections with their unread counts', {}, async (view) => {
    const { page } = view;
    await lists(view, HOME);
    // The account's own button sums them up.
    const home = page.getByRole('button', { name: 'Robin Vale: Home' });
    const homeSays = async () => (await home.innerText()).split(/\n+/);
    await eventually(homeSays, ['R', '6']);

    // People go by who wrote last, rooms by their names.
    await view.world('push', '!dov:example.org', { id: '$oil', sender: DOV, text: 'Out of oil' });
    await view.world('unread', '!dov:example.org', { messages: 1 });
    await view.world('push', TRAIL, { id: '$fog', sender: BRAM, text: 'Fog ahead' });
    await view.world('unread', TRAIL, { messages: 12, mentions: 1 });
    await lists(view, [
      ...PAGES,
      'PEOPLE',
      'Dov Ashby 1',
      'Ada Quill',
      'ROOMS',
      'Attic',
      'Garden Club 2',
      'Harbor Plans',
      'Ledger 4',
      'Notices',
      'Trail Notes 12',
    ]);
    await eventually(homeSays, ['R', '19']);

    // Read, renamed, joined and left on another device.
    await view.world('unread', LEDGER, {});
    await view.world('change', HARBOR, { name: 'Pier Plans' });
    await view.world('addRoom', { roomId: '!boats:example.org', name: 'Boats' });
    await view.world('forget', NOTICES);
    await lists(view, [
      ...PAGES,
      'PEOPLE',
      'Dov Ashby 1',
      'Ada Quill',
      'ROOMS',
      'Attic',
      'Boats',
      'Garden Club 2',
      'Ledger',
      'Pier Plans',
      'Trail Notes 12',
    ]);
  });

  check('a room opens from the list, by mouse and by keyboard', {}, async (view) => {
    const { page } = view;
    await view.openRoom('Harbor Plans');
    await view.message('See you at the pier').waitFor();
    assert.match(page.url(), /#\/home\/.*harbor/);

    await view.row('Attic').focus();
    await page.keyboard.press('Enter');
    await view.message('Boxes are upstairs').waitFor();
    await eventually(() => view.title.innerText(), 'Attic');

    // An unread room is read by being opened, and its count goes.
    await view.openRoom('Garden Club 2 unread messages');
    await view.message('Rain is due tonight').waitFor();
    const read = HOME.map((row) => (row === 'Garden Club 2' ? 'Garden Club' : row));
    await lists(view, [...read, 'THREADS IN THIS ROOM'], 'the count is gone');
    await page.goBack();
    await view.message('Boxes are upstairs').waitFor();
  });

  check('a closed section keeps its unread rooms and the open one', {}, async (view) => {
    const { page } = view;
    await view.button('People').click();
    await lists(view, [...PAGES, 'PEOPLE', ...HOME.slice(HOME.indexOf('ROOMS'))]);

    // By keyboard too. Closed, the rooms go by who wrote last.
    await view.button('Rooms').focus();
    await page.keyboard.press('Enter');
    await lists(view, [...PAGES, 'PEOPLE', 'ROOMS', 'Garden Club 2', 'Ledger 4']);
    await view.world('push', LEDGER, { id: '$coins', sender: ADA, text: 'Coins too' });
    await view.world('unread', LEDGER, { messages: 5, mentions: 1 });
    await lists(view, [...PAGES, 'PEOPLE', 'ROOMS', 'Ledger 5', 'Garden Club 2']);
    await view.world('unread', GARDEN, {});
    await lists(view, [...PAGES, 'PEOPLE', 'ROOMS', 'Ledger 5']);

    // They are still closed when the app is opened again.
    await page.reload();
    await lists(view, [...PAGES, 'PEOPLE', 'ROOMS', 'Garden Club 2', 'Ledger 4']);
    await view.openRoom('Ledger 4 unread messages, 1 mention');
    await view.message('The audit is done').waitFor();
    const opened = [...PAGES, 'PEOPLE', 'ROOMS', 'Garden Club 2', 'Ledger', 'THREADS IN THIS ROOM'];
    await lists(view, opened, 'read, it stays while it is open');

    await view.button('Rooms').click();
    await view.button('People').click();
    await away(view);
    await lists(view, [
      ...HOME.map((row) => (row === 'Ledger 4' ? 'Ledger' : row)),
      'THREADS IN THIS ROOM',
    ]);
  });

  check('a room is marked as read, and its link copied, from its menu', {}, async (view) => {
    const { page, over } = view;
    const items = [
      'Mark as Read',
      'Notifications',
      'Load media manually',
      'Pin Room',
      'Invite',
      'Copy Link',
      'Room Settings',
      'Leave Room',
    ];
    await view.row('Garden Club').click({ button: 'right' });
    await over.getByRole('button', { name: 'Leave Room' }).waitFor();
    assert.deepEqual(await view.offered(), items);
    await view.choose('Mark as Read');
    await over.getByRole('button', { name: 'Leave Room' }).waitFor({ state: 'detached' });
    await view.askedFor('room.markRead', { ...readAll, roomId: GARDEN });
    await away(view);
    const read = HOME.map((row) => (row === 'Garden Club 2' ? 'Garden Club' : row));
    await lists(view, read);

    // The button that a row shows under the pointer opens the same menu.
    await view.row('Garden Club').hover();
    await view.button('Room options').click();
    await over.getByRole('button', { name: 'Leave Room' }).waitFor();
    assert.deepEqual(await view.offered(), items);
    assert.ok(await over.getByRole('button', { name: 'Mark as Read' }).isDisabled());
    await view.choose('Copy Link');
    await view.copies(`https://matrix.to/#/${GARDEN}?via=example.org`);

    // With the arrow keys, and away with Escape.
    await view.row('Ledger').click({ button: 'right' });
    await over.getByRole('button', { name: 'Leave Room' }).waitFor();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await view.askedFor(
      'room.markRead',
      { ...readAll, roomId: GARDEN },
      { ...readAll, roomId: LEDGER }
    );
    await view.row('Ledger').click({ button: 'right' });
    await over.getByRole('button', { name: 'Leave Room' }).waitFor();
    await page.keyboard.press('Escape');
    await over.getByRole('button', { name: 'Leave Room' }).waitFor({ state: 'detached' });
  });

  check('all people or all rooms are marked as read at once', {}, async (view) => {
    const { over } = view;
    await view.world('unread', '!dov:example.org', { messages: 3 });
    await view.button('Home options').click();
    await view.choose('Mark Rooms as Read');
    const rooms = [HARBOR, GARDEN, LEDGER, TRAIL, ATTIC, NOTICES];
    await view.askedFor('rooms.markRead', { roomIds: rooms, private: false });
    await lists(view, [
      ...PAGES,
      'PEOPLE',
      'Ada Quill',
      'Dov Ashby 3',
      'ROOMS',
      'Attic',
      'Garden Club',
      'Harbor Plans',
      'Ledger',
      'Notices',
      'Trail Notes',
    ]);
    await view.button('Home options').click();
    await over.getByRole('button', { name: 'Mark Rooms as Read' }).waitFor();
    assert.ok(await over.getByRole('button', { name: 'Mark Rooms as Read' }).isDisabled());
    await view.choose('Mark Direct Chats as Read');
    await view.askedFor(
      'rooms.markRead',
      { roomIds: rooms, private: false },
      { roomIds: ['!ada:example.org', '!dov:example.org'], private: false }
    );
    await eventually(async () => (await view.listed()).includes('Dov Ashby'), true, 'read');
  });

  check('pinned rooms stand on top, in the order they are dragged to', {}, async (view) => {
    const { page } = view;
    const moved = (item, to) => ({ list: 'pinnedRooms', item, to });
    await view.actOn('Attic', 'Pin Room');
    await view.actOn('Dov Ashby', 'Pin Room');
    await away(view);
    const rest = ['ROOMS', 'Garden Club 2', 'Harbor Plans', 'Ledger 4', 'Notices', 'Trail Notes'];
    const pinned = (...rows) => [...PAGES, 'PINNED', ...rows, 'PEOPLE', 'Ada Quill', ...rest];
    await lists(view, pinned('Attic', 'Dov Ashby'));

    const from = await view.row('Dov Ashby').boundingBox();
    const to = await view.row('Attic').boundingBox();
    // By its picture, which stands before the link.
    const x = from.x - 16;
    // At a person's pace: they see where it goes, let go, and hold still.
    const drag = async (toX, toY) => {
      await page.mouse.move(x, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(x, from.y + from.height / 2 - 8, { steps: 3 });
      await page.waitForTimeout(100);
      await page.mouse.move(x, to.y + 6, { steps: 6 });
      await page.waitForTimeout(200);
      if (toX !== x || toY !== to.y + 6) {
        await page.mouse.move(toX, toY, { steps: 6 });
        await page.waitForTimeout(200);
      }
      await page.mouse.up();
    };
    const asked = [moved(ATTIC, { t: 'on' }), moved('!dov:example.org', { t: 'on' })];

    // Let go beside the list, it stays where it was.
    await drag(700, 300);
    await lists(view, pinned('Attic', 'Dov Ashby'), 'let go elsewhere');
    await view.askedFor('account.arrange', ...asked);

    const row = await view.row('Dov Ashby').elementHandle();
    await drag(x, to.y + 6);
    await lists(view, pinned('Dov Ashby', 'Attic'), 'dragged');
    asked.push(moved('!dov:example.org', { t: 'before', other: ATTIC }));
    await view.askedFor('account.arrange', ...asked);
    assert.ok(await row.evaluate((element) => element.isConnected), 'the same row, moved');
    await away(view);

    await view.button('Pinned').click();
    await lists(view, pinned());
    await view.button('Pinned').click();
    await view.actOn('Dov Ashby', 'Unpin Room');
    await view.actOn('Attic', 'Unpin Room');
    await away(view);
    await lists(view, HOME);
    asked.push(moved('!dov:example.org', { t: 'out' }), moved(ATTIC, { t: 'out' }));
    await view.askedFor('account.arrange', ...asked);
  });

  check('a muted room goes to the end, and comes back', {}, async (view) => {
    const { page, over } = view;
    const mute = over.getByRole('menuitemcheckbox', { name: 'Mute this room' });
    const closed = async () => {
      await page.keyboard.press('Escape');
      await mute.waitFor({ state: 'detached' });
      await page.keyboard.press('Escape');
      await view.over.getByRole('button', { name: 'Leave Room' }).waitFor({ state: 'detached' });
    };
    await view.actOn('Attic', 'Notifications');
    await mute.click();
    await view.askedFor('notifications.muteRoom', { roomId: ATTIC, muted: true });
    await closed();
    await away(view);
    const rest = HOME.filter((row) => row !== 'Attic');
    await lists(view, [...rest, 'MUTED', 'Attic']);
    const rules = (await view.asked('notifications.setRules')).at(-1);
    assert.deepEqual(rules.rooms, [{ roomId: ATTIC, muted: true, suppressAtRoom: false }]);

    await view.button('Muted').click();
    await lists(view, [...rest, 'MUTED']);
    await view.button('Muted').click();
    await view.actOn('Attic', 'Notifications Muted');
    await mute.click();
    await view.askedFor(
      'notifications.muteRoom',
      { roomId: ATTIC, muted: true },
      { roomId: ATTIC, muted: false }
    );
    await closed();
    await away(view);
    await lists(view, HOME);
  });

  check('someone is invited from the list', {}, async (view) => {
    const { over } = view;
    await view.actOn('Harbor Plans', 'Invite');
    const invite = over.getByRole('button', { name: 'Invite', exact: true }).last();
    const field = over.getByRole('combobox', { name: 'Invite to Harbor Plans' });
    await field.waitFor();
    assert.ok(await invite.isDisabled(), 'nobody to invite yet');
    await view.world('refuse', 'room.invite', 'They cannot be invited');
    await field.fill('@fern:example.org');
    await field.press('Enter');
    await invite.click();
    await over.getByText('They cannot be invited').waitFor();
    await view.world('allow', 'room.invite');
    await invite.click();
    const fern = { roomId: HARBOR, userId: '@fern:example.org' };
    await view.askedFor('room.invite', fern, fern);
    await over.getByText('fern is invited.').waitFor();
    assert.equal(await field.inputValue(), '', 'ready for someone else');
  });

  check('a room is left once it is confirmed', {}, async (view) => {
    const { page, over } = view;
    await view.actOn('Notices', 'Leave Room');
    const question = over.getByRole('heading', { name: 'Leave Notices?' });
    await question.waitFor();
    await page.keyboard.press('Escape');
    await question.waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await over.getByRole('button', { name: 'Leave Room' }).waitFor({ state: 'detached' });
    await away(view);
    await lists(view, HOME, 'nothing was left');
    assert.deepEqual(await view.asked('room.leave'), []);

    // Refused, the question says so and can be answered again.
    await view.actOn('Notices', 'Leave Room');
    await view.world('refuse', 'room.leave', 'Not today');
    await view.choose('Leave');
    await over.getByRole('status').getByText('Not today').waitFor();
    await view.world('allow', 'room.leave');
    await view.choose('Leave');
    await view.askedFor('room.leave', { roomId: NOTICES }, { roomId: NOTICES });
    await away(view);
    await lists(
      view,
      HOME.filter((row) => row !== 'Notices')
    );
  });

  check('invites are counted, and new chats and rooms start here', {}, async (view) => {
    const { page, over } = view;
    await view.world('addRoom', {
      roomId: '!watch:example.org',
      name: 'Night Watch',
      membership: 'invited',
      inviter: { userId: ADA, displayName: 'Ada Quill' },
    });
    const invited = HOME.map((row) => (row === 'Invites' ? 'Invites 1' : row));
    await lists(view, invited);
    await view.link('Invites 1 invite').click();
    await page.getByText('Night Watch').first().waitFor();

    await view.button('New chat').click();
    await page.getByRole('heading', { name: 'New chat', exact: true }).waitFor();
    await view.button('Add a room').click();
    assert.deepEqual(await view.offered(), ['Create Room', 'Join with an address']);
    await view.choose('Create Room');
    const box = page.getByRole('dialog', { name: 'Create a room' });
    await box.waitFor();
    await page.keyboard.press('Escape');
    await box.waitFor({ state: 'detached' });
    await view.button('Add a room').click();
    await view.choose('Join with an address');
    await over.getByPlaceholder('#community:server').waitFor();
  });

  check('a room is found by its name', {}, async (view) => {
    const { page, over } = view;
    await view.button('Find a room').click();
    const search = over.getByRole('textbox');
    await search.waitFor();
    await page.keyboard.press('Escape');
    await search.waitFor({ state: 'detached' });

    await page.keyboard.press('ControlOrMeta+k');
    await search.fill('not');
    await eventually(() => view.offered(), ['Notices', 'Trail Notes'], 'what was found');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await search.waitFor({ state: 'detached' });
    await eventually(() => view.title.innerText(), 'Trail Notes');
  });

  check('someone writing in a room shows on its row', {}, async (view) => {
    const typing = view.row('Trail Notes').getByTestId('room-typing');
    await view.sees(view.row('Trail Notes'));
    await view.world('type', TRAIL, [ADA]);
    await view.sees(typing);
    const told = () => view.row('Trail Notes').getAttribute('aria-description');
    await eventually(told, 'Someone is typing', 'a screen reader is told');
    await view.world('type', TRAIL, []);
    await typing.waitFor({ state: 'detached' });
    await eventually(told, null, 'and no longer');
  });

  check('pinned rooms that are refused say so, and can be tried again', {}, async (view) => {
    const { page } = view;
    const { mouse } = page;
    const tellsAndRetries = async (words) => {
      await page.getByRole('status').filter({ hasText: words }).waitFor();
      // The menu stays, to try again there too.
      await page.keyboard.press('Escape');
      await view.world('allow', 'account.arrange');
      const retry = page.getByRole('button', { name: 'Retry' });
      await retry.click();
      await retry.waitFor({ state: 'detached' });
    };
    const rest = (...people) => ['PEOPLE', ...people, ...HOME.slice(HOME.indexOf('ROOMS'))];

    await view.world('refuse', 'account.arrange', 'Not now');
    await view.actOn('Dov Ashby', 'Pin Room');
    await tellsAndRetries('Could not pin the room.');
    await away(view);
    await lists(view, [...PAGES, 'PINNED', 'Dov Ashby', ...rest('Ada Quill')]);
    await view.actOn('Ada Quill', 'Pin Room');
    await away(view);
    const ofPinned = async () => (await view.listed()).slice(PAGES.length + 1, PAGES.length + 3);
    await eventually(ofPinned, ['Dov Ashby', 'Ada Quill'], 'both pinned');

    await view.world('refuse', 'account.arrange', 'Not now');
    const from = await view.row('Ada Quill').boundingBox();
    const to = await view.row('Dov Ashby').boundingBox();
    const x = from.x - 16;
    await mouse.move(x, from.y + from.height / 2);
    await mouse.down();
    await mouse.move(x, from.y + from.height / 2 - 8, { steps: 3 });
    await page.waitForTimeout(100);
    await mouse.move(x, to.y + 6, { steps: 6 });
    await page.waitForTimeout(200);
    await mouse.up();
    await page.getByText('Could not move the pinned room.').first().waitFor();
    await eventually(ofPinned, ['Dov Ashby', 'Ada Quill'], 'the order stays');
    await tellsAndRetries('Could not move the pinned room.');
    await away(view);
    await eventually(ofPinned, ['Ada Quill', 'Dov Ashby'], 'moved after all');

    await view.world('refuse', 'account.arrange', 'Not now');
    await view.actOn('Dov Ashby', 'Unpin Room');
    await tellsAndRetries('Could not unpin the room.');
    await away(view);
    await lists(view, [...PAGES, 'PINNED', 'Ada Quill', ...rest('Dov Ashby')]);
  });

  check('a screen reader hears what a row only draws', {}, async (view) => {
    const { page, over } = view;
    const list = page.getByTestId('home-room-list');
    await lists(view, HOME);
    assert.equal(await list.getByRole('banner').count(), 0, 'no section is the head of the page');
    assert.equal(await view.row('Attic').getAttribute('aria-description'), null);
    await view.actOn('Attic', 'Notifications');
    await over.getByRole('menuitemcheckbox', { name: 'Mute this room' }).click();
    await page.keyboard.press('Escape');
    await eventually(
      () => view.row('Attic').getAttribute('aria-description'),
      'Notifications: Muted',
      'muted'
    );
  });

  check('the threads of the open room are listed under the rooms', {}, async (view) => {
    const { page } = view;
    await view.openRoom('Harbor Plans');
    await page.getByText('No threads yet').waitFor();
    // Read as it was opened: a read that comes after the replies leaves them
    // unread, and counted.
    await eventually(async () => (await view.asked('timeline.markRead')).length, 1, 'read');
    await view.world(
      'push',
      HARBOR,
      { id: '$oak', sender: ADA, text: 'Oak or pine?', threadRoot: '$order' },
      { id: '$pine', sender: BRAM, text: 'Pine will do', threadRoot: '$order' }
    );
    await lists(view, [...HOME, 'THREADS IN THIS ROOM', 'I can order the planks Pine will do']);
    await view.button('I can order the planks Pine will do').click();
    await page.getByText('Oak or pine?', { exact: true }).waitFor();

    await view.button('Threads in this Room').click();
    await lists(view, [...HOME, 'THREADS IN THIS ROOM'], 'closed');
  });

  check('a space has a list of its own, with its sections', {}, async (view) => {
    const { page, over } = view;
    await view.world('unread', '!kilns:example.org', { messages: 3 });
    const guild = page.getByRole('button', { name: /^Makers Guild/ }).first();
    await eventually(() => guild.innerText(), 'Ma\n\n3');
    await guild.click();
    const pages = ['Browse Rooms', 'Message Search'];
    await lists(view, [...pages, 'ROOMS', 'Looms', 'CRAFTS', 'Kilns 3']);
    await view.button('Rooms').first().click();
    await view.button('Crafts').first().click();
    await lists(view, [...pages, 'ROOMS', 'CRAFTS', 'Kilns 3'], 'closed');
    await view.button('Rooms').first().click();

    await view.button('Space options').click();
    await over.getByRole('button', { name: 'Leave Space' }).waitFor();
    assert.deepEqual(await view.offered(), [
      'Mark as Read',
      'Invite',
      'Copy Link',
      'Space Settings',
      'Leave Space',
    ]);
    await view.choose('Mark as Read');
    await view.askedFor('rooms.markRead', {
      roomIds: ['!looms:example.org', '!kilns:example.org'],
      private: false,
    });
    await lists(view, [...pages, 'ROOMS', 'Looms', 'CRAFTS'], 'read');

    await view.openRoom('Looms');
    await view.message('The warp is set').waitFor();
    await page.getByRole('button', { name: 'Robin Vale: Home' }).click();
    await lists(view, HOME, 'back at home');
  });

  check(
    'a space dragged far down Browse Rooms and let go beside it goes back',
    {},
    async (view) => {
      const { page } = view;
      const via = ['example.org'];
      const child = (roomId, order) => ({ roomId, via, order, suggested: false, ts: 0 });
      const halls = Array.from({ length: 30 }, (_, index) => `Hall ${index + 10}`);
      const idOf = (name) => `!${name.toLowerCase().replace(' ', '')}:example.org`;
      const benchesOf = (hall) => ['a', 'b', 'c', 'd'].map((bench) => `${hall}${bench}`);
      await Promise.all(
        halls.flatMap((hall) => [
          view.world('addRoom', { roomId: idOf(hall), name: hall, isSpace: true }),
          ...benchesOf(hall).map((bench) =>
            view.world('addRoom', { roomId: idOf(bench), name: `Bench ${bench}` })
          ),
        ])
      );
      await view.world('setSpaces', [
        { roomId: '!guild:example.org', children: halls.map((hall) => child(idOf(hall), hall)) },
        ...halls.map((hall) => ({
          roomId: idOf(hall),
          children: benchesOf(hall).map((bench) => child(idOf(bench), bench)),
        })),
      ]);
      await page
        .getByRole('button', { name: /^Makers Guild/ })
        .first()
        .click();
      await view.link('Browse Rooms').click();
      const browse = page.getByTestId('browse-rooms');
      const groupOf = (hall) => browse.locator(`[data-group="${idOf(hall)}"]`);
      const order = () =>
        browse.locator('[data-group]').evaluateAll((all) => all.map((one) => one.dataset.group));
      await groupOf('Hall 39').getByText('Bench Hall 39d', { exact: true }).waitFor();
      await browse.getByRole('button', { name: 'Arrange', exact: true }).click();
      const before = await order();
      assert.equal(before.length, 31);
      const grip = groupOf('Hall 14').locator('[data-heading] [data-grip]');
      await grip.scrollIntoViewIfNeeded();
      // What was scrolled is where the pointer finds it a frame later.
      await page.waitForTimeout(100);

      const started = await browse.locator('[data-page-scroll]').evaluate((one) => one.scrollTop);
      const { x, y, width, height } = await grip.boundingBox();
      await page.mouse.move(x + width / 2, y + height / 2);
      await page.mouse.down();
      // Held near the lower edge, the page goes on by itself, far from it.
      await page.mouse.move(x + width / 2, 795, { steps: 6 });
      await browse.locator('[data-dragged="true"]').waitFor();
      await page.waitForFunction((from) => {
        const one = document.querySelector('[data-page-scroll]');
        return one.scrollTop > from + 4 * one.clientHeight;
      }, started);
      // Let go beside the page, it goes back to its place.
      await page.mouse.move(700, 5, { steps: 6 });
      await page.mouse.up();
      await browse.locator('[data-dragged="true"]').waitFor({ state: 'detached' });
      assert.deepEqual(await order(), before);
      const written = await page.evaluate(() =>
        window.mockBackend.calls().filter(({ method }) => method === 'room.setState')
      );
      assert.deepEqual(written, []);
    }
  );

  check('an account without rooms is told how to start', {}, async (view) => {
    const { page } = view;
    await view.sees(view.row('Harbor Plans'));
    const ids = ['ada', 'attic', 'dov', 'garden', 'harbor', 'ledger', 'notices', 'trail'];
    await Promise.all(ids.map((id) => view.world('forget', `!${id}:example.org`)));
    await lists(view, [...PAGES, 'New chat', 'Create Room', 'Join with an address']);
    // Out of the rooms of its spaces too, the page beside the list has the ways to start.
    await Promise.all(['kilns', 'looms'].map((id) => view.world('forget', `!${id}:example.org`)));
    await page.getByText('No rooms or direct chats here yet', { exact: true }).waitFor();
    await lists(view, PAGES);
    await view.link('Invites').click();
    await view.button('Create Room').waitFor();
    await page.getByText('No rooms or direct chats here yet', { exact: true }).waitFor();
  });
});
