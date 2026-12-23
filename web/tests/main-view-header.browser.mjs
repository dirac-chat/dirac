// What stands around a room's messages in the whole app, on the mock backend:
// its header with the menu, pinned messages, recent mentions, search and Jump
// to Time, and below the messages who writes, who has read, and what a room
// that is closed or to be read only says.
import assert from 'node:assert/strict';
import { NOW, eventually, mainViewSuite } from './support/mainView.mjs';

const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const CLEO = '@cleo:example.org';
const HARBOR = '!harbor:example.org';
const LEDGER = '!ledger:example.org';
const TRAIL = '!trail:example.org';
const at = `/home/${HARBOR}`;
const PIER = 'See you at the pier';
const DAY = 24 * 60 * 60 * 1000;
const MIDNIGHT = NOW - (NOW % DAY);

await mainViewSuite((check) => {
  check('the header names the room and its topic', { at }, async (view) => {
    const { page, over } = view;
    await eventually(() => view.title.innerText(), 'Harbor Plans');
    await view.button('Repairs before the summer season').click();
    await over.getByText('Repairs before the summer season').waitFor();
    await page.keyboard.press('Escape');
    await over.getByText('Repairs before the summer season').waitFor({ state: 'detached' });
    await view.world('change', HARBOR, { name: 'Pier Plans', topic: 'Berths first' });
    await eventually(() => view.title.innerText(), 'Pier Plans');
    await view.button('Berths first').waitFor();
  });

  check(
    "the room's menu marks it as read, links to it and leaves it",
    { at: `/home/${LEDGER}` },
    async (view) => {
      const { page, over } = view;
      await view.message('The audit is done').waitFor();
      const more = view.button('More options').first();
      const leave = over.getByRole('button', { name: 'Leave Room', exact: true });
      // It was read by being opened.
      await eventually(async () => (await view.asked('timeline.markRead')).length > 0, true);
      await more.click();
      await leave.waitFor();
      assert.deepEqual(await view.offered(), [
        'Mark as Read',
        'Notifications',
        'Block Media',
        'Invite',
        'Copy Link',
        'Room Settings',
        'Jump to Time',
        'Leave Room',
      ]);
      const read = over.getByRole('button', { name: 'Mark as Read' });
      await eventually(() => read.isDisabled(), true, 'nothing left to read');
      await view.world('unread', LEDGER, { messages: 2 });
      await eventually(() => read.isDisabled(), false, 'something to read');
      await read.click();
      await leave.waitFor({ state: 'detached' });
      await view.askedFor('room.markRead', {
        roomId: LEDGER,
        private: false,
        mainOnly: false,
        keepMarkedUnread: false,
      });

      await more.focus();
      await page.keyboard.press('Enter');
      await view.choose('Copy Link');
      await view.copies(`https://matrix.to/#/${LEDGER}?via=example.org`);

      await more.click();
      await view.choose('Invite');
      const field = over.getByRole('combobox', { name: 'Invite to Ledger' });
      await field.fill('@fern:example.org');
      await field.press('Enter');
      await over.getByRole('button', { name: 'Invite', exact: true }).last().click();
      await view.askedFor('room.invite', { roomId: LEDGER, userId: '@fern:example.org' });
      await page.keyboard.press('Escape');
      await field.waitFor({ state: 'detached' });

      await more.click();
      await leave.click();
      await over.getByRole('heading', { name: 'Leave Ledger?' }).waitFor();
      await view.choose('Leave');
      await view.askedFor('room.leave', { roomId: LEDGER });
      await view.row('Ledger').waitFor({ state: 'detached' });
    }
  );

  check('messages from a time are jumped to', { at: `/home/${TRAIL}` }, async (view) => {
    const { over } = view;
    await view.message('Trail note 260').waitFor();
    const jump = async (preset) => {
      await view.button('More options').first().click();
      await view.choose('Jump to Time');
      await view.choose(preset);
    };
    const rows = { showHidden: false, hideMembership: false, hideProfile: true };
    const yesterday = { roomId: TRAIL, ts: MIDNIGHT - DAY, rows };
    await jump('Yesterday');
    await over.getByRole('button', { name: '12:00 AM' }).waitFor();
    await over.getByRole('button', { name: '13 May 2031' }).waitFor();
    await view.world('refuse', 'room.eventAt', 'Nothing was found');
    await view.choose('Open Timeline');
    await over.getByText('Nothing was found').waitFor();
    await view.world('allow', 'room.eventAt');
    await view.choose('Open Timeline');
    await over.getByText('Jump to Time').waitFor({ state: 'detached' });
    await view.sees(view.message('Trail note 249'), 'the first of yesterday');
    await view.askedFor('room.eventAt', yesterday, yesterday);

    await jump('Beginning');
    await view.choose('Open Timeline');
    await view.sees(view.message('Trail note 1'), 'the first of all');
    const first = MIDNIGHT - DAY + 12 * 60 * 60 * 1000 - 260 * 60 * 60 * 1000;
    await view.askedFor('room.eventAt', yesterday, yesterday, { roomId: TRAIL, ts: first, rows });
  });

  check('pinned messages are listed, opened and unpinned', { at }, async (view) => {
    const { page, over } = view;
    await view.message(PIER).waitFor();
    await view.button('Pinned messages').click();
    await over.getByText('No Pinned Messages').waitFor();
    await view.choose('Close');
    await over.getByText('No Pinned Messages').waitFor({ state: 'detached' });

    await view.world('change', HARBOR, {}, { pinnedEventIds: ['$survey', '$tides'] });
    const pins = page.getByRole('button', { name: 'Pinned messages' });
    await eventually(() => pins.innerText(), '2');
    await pins.click();
    const survey = over.getByText('The dock survey is back');
    const tides = over.getByText('High tide is at noon');
    await survey.waitFor();
    await tides.waitFor();
    const tops = [(await tides.boundingBox()).y, (await survey.boundingBox()).y];
    assert.ok(tops[0] < tops[1], 'the one pinned last comes first');

    await over.getByRole('button', { name: 'Unpin' }).first().click();
    await view.askedFor('room.setState', {
      roomId: HARBOR,
      type: 'm.room.pinned_events',
      stateKey: '',
      content: { pinned: ['$survey'] },
    });
    await tides.waitFor({ state: 'detached' });
    await over.getByRole('button', { name: 'Open', exact: true }).click();
    await survey.waitFor({ state: 'detached' });
    await view.sees(view.message('The dock survey is back'));
    await eventually(() => page.url().endsWith('/%24survey'), true, 'the address is the message');
  });

  check('recent mentions are listed and opened', { at }, async (view) => {
    const { page, over } = view;
    await view.message(PIER).waitFor();
    await view.button('Recent mentions').click();
    await over.getByText('Recent Mentions').waitFor();
    await view.choose('Close');
    await over.getByText('Recent Mentions').waitFor({ state: 'detached' });

    await view.openRoom('Ledger 4');
    await view.message('The audit is done').waitFor();
    await view.button('Recent mentions').click();
    await over.getByText('please sign').waitFor();
    await over.getByRole('button', { name: 'Open', exact: true }).click();
    await eventually(() => page.url().endsWith('/%24sign'), true, 'the address is the message');
  });

  check('the room is searched, and a result opened', { at: `/home/${TRAIL}` }, async (view) => {
    const { page, over } = view;
    await view.message('Trail note 260').waitFor();
    await page.getByRole('textbox', { name: 'Search messages' }).click();
    await over.getByRole('button', { name: 'This room, #Trail Notes' }).waitFor();
    await page.keyboard.type('note 7');
    await page.keyboard.press('Enter');
    await page.getByText('Results for "note 7"').waitFor();
    await page.getByText('11 results').waitFor();
    const [search] = (await view.asked('raw.request')).filter(({ path }) =>
      path.endsWith('/search')
    );
    const { search_term: term, filter } = search.body.search_categories.room_events;
    assert.equal(term, 'note 7');
    assert.deepEqual(filter.rooms, [TRAIL]);

    // The newest comes first; the results stay beside the message opened.
    await view.button('Open').first().click();
    await view.sees(view.message('Trail note 79'));
    assert.equal(await page.getByText('11 results').count(), 1);
    await view.button('Close the search').click();
    await page.getByText('11 results').waitFor({ state: 'detached' });
    await page.getByText('4 Members').waitFor();
    await view.sees(view.message('Trail note 79'));
  });

  check('who is writing shows below the messages', { at }, async (view) => {
    const { page } = view;
    await view.message(PIER).waitFor();
    const line = page.getByTestId('room-view-typing');
    await view.world('type', HARBOR, [CLEO]);
    await eventually(() => line.innerText(), 'Cleo Marsh is typing...');
    await view.world('type', HARBOR, [CLEO, ADA]);
    await eventually(() => line.innerText(), 'Cleo Marsh and Ada Quill are typing...');
    await page.getByRole('button', { name: 'Drop Typing Status' }).click();
    await view.askedFor('room.dropTyping', { roomId: HARBOR });
    await line.waitFor({ state: 'detached' });
  });

  check('who has read the newest message shows below it', { at }, async (view) => {
    const { page, over } = view;
    await view.message(PIER).waitFor();
    const readers = page.getByRole('button', { name: 'Show users following the conversation' });
    assert.equal(await readers.count(), 0);
    await view.world('patch', HARBOR, '$pier', {
      receipts: [
        { userId: BRAM, ts: 0 },
        { userId: CLEO, ts: 0 },
      ],
    });
    await readers.click();
    await over.getByText('Bram Tenfold').waitFor();
    await over.getByText('Cleo Marsh').waitFor();
  });

  check('typing anywhere writes in the message box', { at }, async (view) => {
    const { page } = view;
    await view.message(PIER).click();
    await page.keyboard.type('Boat first');
    await eventually(() => view.composer.innerText(), 'Boat first');
    await page.keyboard.press('Enter');
    await view.sees(view.message('Boat first'));
  });

  check('a closed room leads to the one after it', {}, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await view.message('Boxes are upstairs').waitFor();
    await view.world('change', '!attic:example.org', {
      tombstoned: true,
      successor: '!garden:example.org',
    });
    await page.getByText('This room has been replaced and is no longer active.').waitFor();
    assert.equal(await view.composer.count(), 0);
    await view.button('Open New Room').click();
    await eventually(() => view.title.innerText(), 'Garden Club');
  });

  check('a room to read only says so', { at: '/home/!notices:example.org' }, async (view) => {
    const { page, over } = view;
    await view.message('Gates close at six').waitFor();
    await page.getByText('You do not have permission to post in this room').waitFor();
    assert.equal(await view.composer.count(), 0);
    await view.button('More options').first().click();
    await over.getByRole('button', { name: 'Invite', exact: true }).waitFor();
    assert.ok(await over.getByRole('button', { name: 'Invite', exact: true }).isDisabled());
    // The room's beginning invites nobody either.
    assert.ok(await view.button('Invite Member').isDisabled());
  });

  check('the beginning of a room invites', { at: `/home/${HARBOR}` }, async (view) => {
    await view.button('Invite Member').click();
    await view.over.getByRole('combobox', { name: 'Invite to Harbor Plans' }).waitFor();
  });
});
