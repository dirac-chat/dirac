// When the page reads a room on its own, and what it does when a read fails:
// only what was on screen, in a window in use, is read (not under a dialog,
// not a message only partly in view); an Escape something else used reads
// nothing; reads go one at a time and are tried again while their view is up,
// a thread's too, but one the homeserver refuses for good is not; a refused
// Mark as Read keeps the Jump to Unread offer. The page's reads are watched
// and held at the worker boundary (`readControls.mjs`). Where a room opens is
// the `read-position` suite's. It needs what the `app` suite needs; see the
// README.

import assert from 'node:assert/strict';
import { eventually } from './support/homeserver.mjs';
import { PATIENCE, SETTLE, pause, readAccounts, readPage } from './support/readSuite.mjs';

const { me, friend, markers, room } = await readAccounts();
const origin = await room('Square');
// Rooms read to their end, for what comes in while they are open.
const covered = await room('Covered');
await markers(covered.roomId, covered.latest, covered.latest);
const escaped = await room('Escaped');
const refused = await room('Refused', 'marker not loaded');
const forbidden = await room('Forbidden');
await markers(forbidden.roomId, forbidden.latest, forbidden.latest);
const suggested = await room('Suggested');
await me.send(suggested.roomId, 'Suggested mine');
const offered = await room('Offered', 'marker not loaded');
const triggered = await room('Triggered');
const escapeOffer = await room('Escape offer', 'marker not loaded');
const elsewhere = await room('Read elsewhere', 'marker not loaded');
const overlap = await room('Overlap');
await markers(overlap.roomId, overlap.latest, overlap.latest);
const leftRoom = await room('Left');
await markers(leftRoom.roomId, leftRoom.latest, leftRoom.latest);
const threaded = await room('Threaded');
await markers(threaded.roomId, threaded.latest, threaded.latest);
const threadReply = await friend.sendEvent(threaded.roomId, 'm.room.message', {
  msgtype: 'm.text',
  body: 'Threaded reply',
  'm.relates_to': { rel_type: 'm.thread', event_id: threaded.latest },
});
// A voice room: opened, it shows its call, and its chat only on request.
const voiceId = await me.createRoom({
  name: 'Voice',
  preset: 'public_chat',
  creation_content: { type: 'org.matrix.msc3417.call' },
});
await friend.join(voiceId);
const voiceRead = await friend.send(voiceId, 'Voice read');
await markers(voiceId, voiceRead, voiceRead);
const voiceLatest = await friend.send(voiceId, 'Voice unread');
const sliver = await room('Sliver');
await markers(sliver.roomId, sliver.latest, sliver.latest);
await markers(origin.roomId, origin.latest, origin.latest);

const { page, timeline, fullyRead, readUpTo, open, toBottom, check, signIn, finish } =
  await readPage(me);

try {
  await signIn(origin);

  // A message that comes in under a dialog is drawn behind it, not seen: the
  // room stays unread until the dialog closes.
  await check('a message under a dialog is read once the dialog closes', async () => {
    await open(covered);
    await toBottom();
    await page.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    const over = () =>
      timeline.evaluate((scroll) => {
        const box = scroll.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.bottom - 20);
        return !!hit && !scroll.contains(hit);
      });
    await eventually(over, PATIENCE);
    const text = `${covered.name} under the dialog`;
    const under = await friend.send(covered.roomId, text);
    await timeline
      .locator('[data-item-id]')
      .filter({ hasText: text })
      .first()
      .waitFor({ state: 'attached', ...PATIENCE });
    await pause(SETTLE);
    assert.equal(await fullyRead(covered), covered.latest, 'read under the dialog');
    // Closed with a click outside it.
    await page.mouse.click(4, 4);
    await eventually(async () => !(await over()), PATIENCE);
    await eventually(async () => (await fullyRead(covered)) === under, PATIENCE).catch(() =>
      assert.fail('not read once the dialog closed')
    );
  });

  // Scrolled up, a new message that shows only its first line at the bottom
  // of the view is not seen: read once the user scrolls to it.
  await check('a message only partly in view is read once scrolled to', async () => {
    await open(sliver);
    await toBottom();
    await timeline.evaluate((scroll) => {
      // eslint-disable-next-line no-param-reassign
      scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight - 300;
    });
    await pause(1000);
    const text = `${sliver.name} below`;
    const below = await friend.send(sliver.roomId, [text, ...Array(10).fill('more')].join('\n'));
    const row = timeline.locator('[data-item-id]').filter({ hasText: text }).first();
    await row.waitFor({ state: 'attached', ...PATIENCE });
    await timeline.evaluate((scroll, wanted) => {
      const element = Array.from(scroll.querySelectorAll('[data-item-id]')).find((candidate) =>
        candidate.textContent?.includes(wanted)
      );
      if (!element) throw new Error('no row');
      const box = scroll.getBoundingClientRect();
      // eslint-disable-next-line no-param-reassign
      scroll.scrollTop += element.getBoundingClientRect().top - (box.bottom - 24);
    }, text);
    await pause(SETTLE);
    assert.equal(await fullyRead(sliver), sliver.latest, 'read from a sliver');
    await toBottom();
    await eventually(async () => (await fullyRead(sliver)) === below, PATIENCE).catch(() =>
      assert.fail('not read at the bottom')
    );
  });

  // Escape belongs to a dialog that is open, also when it stays open (in its
  // reason field): it does not read the room. (The room's own reads are
  // held, so that only Escape could read it.)
  await check('Escape in a dialog does not read the room', async () => {
    const controls = (name, ...args) =>
      page.evaluate(
        ([method, values]) => Reflect.get(window, 'readControls')[method](...values),
        [name, args]
      );
    await controls('holdReads');
    await open(escaped);
    await page.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    const reason = page.locator('textarea[name="reasonInput"]');
    await reason.waitFor(PATIENCE);
    await reason.focus();
    await page.keyboard.press('Escape');
    await pause(SETTLE);
    const escapes = (await controls('reads')).filter(
      ({ roomId, method }) => roomId === escaped.roomId && method === 'room.markRead'
    );
    assert.equal(escapes.length, 0, 'Escape in the dialog read the room');
    await page.mouse.click(4, 4);
    await reason.waitFor({ state: 'detached', ...PATIENCE });
    await controls('releaseReads');
  });

  // An Escape the composer uses, to close its suggestions or to end an
  // edit, is not one that reads the room; an Escape in the composer with
  // nothing to close still reads it, as in v1.9.3.
  await check('Escape that closes suggestions or ends an edit does not read the room', async () => {
    const controls = (name, ...args) =>
      page.evaluate(
        ([method, values]) => Reflect.get(window, 'readControls')[method](...values),
        [name, args]
      );
    const escapes = async () =>
      (await controls('reads')).filter(
        ({ roomId, method }) => roomId === suggested.roomId && method === 'room.markRead'
      ).length;
    await controls('holdReads');
    await open(suggested);
    // The own message to edit is the newest: in view, its editor is too.
    await toBottom();
    const composer = page.locator('[data-editable-name="RoomInput"]');
    await composer.click();
    await page.keyboard.type(`@${friend.userId.slice(1, 4)}`);
    const suggestions = page.getByText('Mentions', { exact: true });
    await suggestions.waitFor(PATIENCE).catch(() => assert.fail('no suggestions'));
    await composer.focus();
    await page.keyboard.press('Escape');
    await suggestions.waitFor({ state: 'detached', ...PATIENCE });
    await pause(SETTLE);
    assert.equal(await escapes(), 0, 'Escape that closed the suggestions read the room');
    const own = timeline.locator('[data-item-id]').filter({ hasText: 'Suggested mine' }).last();
    await own.hover();
    await page.getByRole('button', { name: 'Edit message' }).click(PATIENCE);
    // The message's own editor, in place of its text.
    const editing = timeline.locator('[data-slate-editor]');
    await editing.waitFor(PATIENCE).catch(() => assert.fail('no edit'));
    await editing.click();
    await page.keyboard.press('Escape');
    await editing.waitFor({ state: 'detached', ...PATIENCE });
    await pause(SETTLE);
    assert.equal(await escapes(), 0, 'Escape that ended the edit read the room');
    // Escape that drops a reply being written is the reply's too.
    const theirs = timeline
      .locator('[data-item-id]')
      .filter({ hasText: `${suggested.name} unread` })
      .last();
    await theirs.hover();
    await theirs.getByRole('button', { name: 'Reply', exact: true }).click(PATIENCE);
    const cancelReply = page.getByRole('button', { name: 'Cancel reply' });
    await cancelReply.waitFor(PATIENCE).catch(() => assert.fail('no reply'));
    await composer.focus();
    await page.keyboard.press('Escape');
    await cancelReply.waitFor({ state: 'detached', ...PATIENCE });
    await pause(SETTLE);
    assert.equal(await escapes(), 0, 'Escape that dropped the reply read the room');
    await composer.focus();
    await page.keyboard.press('Escape');
    await eventually(async () => (await escapes()) === 1, PATIENCE).catch(() =>
      assert.fail('Escape with nothing to close did not read the room')
    );
    await controls('releaseReads');
  });

  // A word that starts with `:`, `@`, `#` or `/` but brings no suggestions
  // leaves nothing for Escape to close: it reads the room at once, as in
  // v1.9.3.
  await check('Escape after a word with no suggestions reads the room', async () => {
    const controls = (name, ...args) =>
      page.evaluate(
        ([method, values]) => Reflect.get(window, 'readControls')[method](...values),
        [name, args]
      );
    const escapes = async () =>
      (await controls('reads')).filter(
        ({ roomId, method }) => roomId === triggered.roomId && method === 'room.markRead'
      ).length;
    await controls('holdReads');
    await open(triggered);
    const composer = page.locator('[data-editable-name="RoomInput"]');
    await composer.click();
    await page.keyboard.type('see you :qqzzxx');
    await pause(SETTLE);
    const emojis = page.getByText('Emojis', { exact: true });
    assert.equal(await emojis.count(), 0, 'emoji suggestions are shown');
    await composer.focus();
    await page.keyboard.press('Escape');
    await eventually(async () => (await escapes()) === 1, PATIENCE).catch(() =>
      assert.fail('Escape with no suggestions shown did not read the room')
    );
    await controls('releaseReads');
    await readUpTo(triggered, triggered.latest);
  });

  // Escape reads the room: the Jump to Unread offer goes with the read, as
  // it did in v1.9.3, also with the newest message out of view.
  await check('Escape takes the Jump to Unread offer away', async () => {
    const controls = (name, ...args) =>
      page.evaluate(
        ([method, values]) => Reflect.get(window, 'readControls')[method](...values),
        [name, args]
      );
    const jump = page.getByText('Jump to Unread', { exact: true });
    await controls('setFocus', false);
    try {
      await open(escapeOffer);
      await jump.waitFor(PATIENCE);
      // Scrolled up, back in the window: nothing reads it on its own.
      await timeline.evaluate((scroll) => {
        // eslint-disable-next-line no-param-reassign
        scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight - 1500;
      });
      await pause(1000);
    } finally {
      await controls('setFocus', true);
    }
    await pause(SETTLE);
    assert.equal(await jump.count(), 1, 'the offer went before Escape');
    assert.equal(await fullyRead(escapeOffer), escapeOffer.read, 'read before Escape');
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await page.keyboard.press('Escape');
    await readUpTo(escapeOffer, escapeOffer.latest);
    await jump
      .waitFor({ state: 'detached', ...PATIENCE })
      .catch(() => assert.fail('the offer stayed after Escape read the room'));
  });

  // A room read on another device takes its offer away, as in v1.9.3.
  await check('a read elsewhere takes the Jump to Unread offer away', async () => {
    const jump = page.getByText('Jump to Unread', { exact: true });
    await page.evaluate(() => Reflect.get(window, 'readControls').setFocus(false));
    try {
      await open(elsewhere);
      await jump.waitFor(PATIENCE);
      await markers(elsewhere.roomId, elsewhere.latest, elsewhere.latest);
      await jump
        .waitFor({ state: 'detached', ...PATIENCE })
        .catch(() => assert.fail('the offer stayed after a read elsewhere'));
    } finally {
      await page.evaluate(() => Reflect.get(window, 'readControls').setFocus(true));
    }
  });

  // Escape in a room whose call is all that is shown reads it, as in
  // v1.9.3: there is no chat to wait for.
  await check('Escape in a call shown without its chat reads the room', async () => {
    await page.locator(`[data-room-id="${voiceId}"]`).first().click(PATIENCE);
    await page.getByTestId('room-title').getByText('Voice', { exact: true }).waitFor(PATIENCE);
    await pause(SETTLE);
    assert.equal(await timeline.count(), 0, 'the chat is shown beside the call');
    assert.equal(await fullyRead({ roomId: voiceId }), voiceRead, 'read before Escape');
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await page.keyboard.press('Escape');
    await readUpTo({ roomId: voiceId }, voiceLatest);
  });

  // Mark as Read next to Jump to Unread, refused: the room stays unread and
  // the offer stays up, to be pressed again.
  await check('a refused Mark as Read keeps the offer', async () => {
    await page.evaluate(() => Reflect.get(window, 'readControls').setFocus(false));
    try {
      await open(offered);
      const jump = page.getByText('Jump to Unread', { exact: true });
      const markRead = page.getByText('Mark as Read', { exact: true });
      await jump.waitFor(PATIENCE);
      await page.evaluate(() => Reflect.get(window, 'readControls').failReads(1));
      await markRead.click(PATIENCE);
      await pause(SETTLE);
      assert.equal(await jump.count(), 1, 'the offer went with a refused read');
      assert.equal(await fullyRead(offered), offered.read, 'read although refused');
      await markRead.click(PATIENCE);
      await jump.waitFor({ state: 'detached', ...PATIENCE });
      await readUpTo(offered, offered.latest);
    } finally {
      await page.evaluate(() => Reflect.get(window, 'readControls').setFocus(true));
    }
  });

  // A message that comes while the read of the one before it is on its way
  // is read after that read ends, never beside it: an older read cannot end
  // after a newer one.
  await check('a newer read waits for the one on its way', async () => {
    const controls = (name, ...args) =>
      page.evaluate(
        ([method, values]) => Reflect.get(window, 'readControls')[method](...values),
        [name, args]
      );
    await open(overlap);
    await toBottom();
    await controls('holdReads');
    try {
      const first = await friend.send(overlap.roomId, `${overlap.name} first`);
      await eventually(async () => (await controls('heldReadCount')) === 1, PATIENCE).catch(() =>
        assert.fail('the first message was not read')
      );
      const text = `${overlap.name} second`;
      const second = await friend.send(overlap.roomId, text);
      await timeline.locator('[data-item-id]').filter({ hasText: text }).first().waitFor(PATIENCE);
      await pause(SETTLE);
      const held = (await controls('reads')).filter(
        ({ roomId, method }) => roomId === overlap.roomId && method === 'timeline.markRead'
      );
      assert.equal(
        await controls('heldReadCount'),
        1,
        `a second read started beside the first: ${JSON.stringify(held.slice(-3))}`
      );
      assert.equal(held[held.length - 1].upTo, first);
      // The second was seen: it is read once the first read ends, also when
      // the user has looked away by then.
      await controls('setFocus', false);
      await controls('releaseReads');
      await readUpTo(overlap, second);
    } finally {
      await controls('releaseReads');
      await controls('setFocus', true);
    }
  });

  // A read refused after the room was left is not tried again: the view
  // that asked for it is gone.
  await check(
    'a message seen before leaving is read though the read before it failed',
    async () => {
      const controls = (name, ...args) =>
        page.evaluate(
          ([method, values]) => Reflect.get(window, 'readControls')[method](...values),
          [name, args]
        );
      await open(leftRoom);
      await toBottom();
      const tries = async (eventId) =>
        (await controls('reads')).filter(
          ({ roomId, method, upTo }) =>
            roomId === leftRoom.roomId && method === 'timeline.markRead' && upTo === eventId
        ).length;
      const say = async (text) => {
        const eventId = await friend.send(leftRoom.roomId, text);
        await timeline
          .locator('[data-item-id]')
          .filter({ hasText: text })
          .first()
          .waitFor(PATIENCE);
        return eventId;
      };
      // One read fails, four seconds after it was asked for: a newer message
      // is seen, and the room is left, before the answer comes.
      await controls('failReads', 1, 4000);
      try {
        const first = await say(`${leftRoom.name} one read fails`);
        await eventually(async () => (await tries(first)) > 0, PATIENCE).catch(() =>
          assert.fail('the first message was not read')
        );
        const second = await say(`${leftRoom.name} seen meanwhile`);
        await pause(500);
        await open(origin);
        assert.equal(await tries(second), 0, 'read before the read on its way ended');
        await eventually(async () => (await tries(second)) > 0, PATIENCE).catch(() =>
          assert.fail('the newer message was not read')
        );
        await pause(3000);
        assert.equal(await tries(second), 1);
      } finally {
        await controls('failReads', 0);
      }
    }
  );

  await check('a read refused after leaving the room is not tried again', async () => {
    const controls = (name, ...args) =>
      page.evaluate(
        ([method, values]) => Reflect.get(window, 'readControls')[method](...values),
        [name, args]
      );
    await open(leftRoom);
    await toBottom();
    // Every read refused, four seconds after it was asked for: the room is
    // left before the answer comes.
    await controls('failReads', 1000, 4000);
    try {
      const tries = async () =>
        (await controls('reads')).filter(
          ({ roomId, method }) => roomId === leftRoom.roomId && method === 'timeline.markRead'
        ).length;
      const earlier = await tries();
      const text = `${leftRoom.name} just before leaving`;
      await friend.send(leftRoom.roomId, text);
      await timeline.locator('[data-item-id]').filter({ hasText: text }).first().waitFor(PATIENCE);
      await eventually(async () => (await tries()) > earlier, PATIENCE).catch(() =>
        assert.fail('the message was not read')
      );
      const before = await tries();
      await open(origin);
      // The refusal comes, and a try again would follow a second later.
      await pause(6000);
      assert.equal(await tries(), before, 'reads of the room left went on');
    } finally {
      await controls('failReads', 0);
    }
  });

  // A thread's read the homeserver refuses is tried again while the thread
  // stays on screen, also when nothing else happens in it afterwards.
  await check('a refused thread read is tried again', async () => {
    await open(threaded);
    await timeline.locator(`[data-thread-root="${threaded.latest}"]`).first().click(PATIENCE);
    await page.getByTestId('thread-header').waitFor(PATIENCE);
    const tries = (reply) =>
      page.evaluate(
        ([id, wanted]) =>
          Reflect.get(window, 'readControls')
            .reads()
            .filter(
              ({ roomId, method, upTo }) =>
                roomId === id && method === 'timeline.markRead' && upTo === wanted
            ),
        [threaded.roomId, reply]
      );
    await eventually(
      async () => (await tries(threadReply)).some(({ answer }) => answer === 'ok'),
      PATIENCE
    ).catch(() => assert.fail('the open thread was not read'));
    await pause(SETTLE);
    // Refused once everything the reply changes has settled: only a try
    // again of the read itself can read it then.
    await page.evaluate(() => Reflect.get(window, 'readControls').failReads(1, 5000));
    const later = await friend.sendEvent(threaded.roomId, 'm.room.message', {
      msgtype: 'm.text',
      body: 'Threaded later',
      'm.relates_to': { rel_type: 'm.thread', event_id: threaded.latest },
    });
    await eventually(
      async () => (await tries(later)).some(({ answer }) => answer === 'ok'),
      PATIENCE
    ).catch(async () => assert.fail(`not tried again: ${JSON.stringify(await tries(later))}`));
    assert.equal((await tries(later))[0].answer, 'refused for the test');
    await page.keyboard.press('Escape');
  });

  // A read the homeserver refuses leaves the room unread and its offer up,
  // and is tried again: the room ends up read.
  await check('a refused read is tried again', async () => {
    await page.evaluate(() => Reflect.get(window, 'readControls').failReads(1));
    await open(refused);
    await eventually(async () => (await fullyRead(refused)) === refused.latest, PATIENCE).catch(
      async () =>
        assert.fail(`not read after a refusal: the marker is on ${await fullyRead(refused)}`)
    );
    const tries = await page.evaluate(
      (id) =>
        Reflect.get(window, 'readControls')
          .reads()
          .filter(({ roomId, method }) => roomId === id && method === 'timeline.markRead'),
      refused.roomId
    );
    assert.ok(tries.length >= 2, `tried once only: ${JSON.stringify(tries)}`);
    assert.equal(tries[0].answer, 'refused for the test');
  });

  // A read the homeserver refuses for good is not sent again while the room
  // stays open, however it is looked at; the next message is read once more.
  await check('a read refused for good is not tried again', async () => {
    const controls = (name, ...args) =>
      page.evaluate(
        ([method, values]) => Reflect.get(window, 'readControls')[method](...values),
        [name, args]
      );
    await open(forbidden);
    await toBottom();
    await pause(SETTLE);
    await controls('failReads', 1000, 50, { status: 403, errcode: 'M_FORBIDDEN' });
    try {
      const tries = async (eventId) =>
        (await controls('reads')).filter(
          ({ method, upTo }) => method === 'timeline.markRead' && upTo === eventId
        ).length;
      for (const text of ['Forbidden one', 'Forbidden two']) {
        const eventId = await friend.send(forbidden.roomId, text);
        await eventually(async () => (await tries(eventId)) > 0, PATIENCE).catch(() =>
          assert.fail(`${text} was not read`)
        );
        await controls('setFocus', false);
        await controls('setFocus', true);
        // Tried again after one second and after two more, it would be here.
        await pause(4000);
        assert.equal(await tries(eventId), 1, `${text} was read again`);
      }
    } finally {
      await controls('failReads', 0);
    }
  });
} finally {
  await finish('read guards');
}
