// What is done with a message in the whole app, on the mock backend: its menu
// and toolbar, reactions, replies, edits, deletions, copying, pinning, and
// what a message that is not sent yet offers. Each check looks at what the
// room shows afterwards and at what the backend was asked for.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { pressAsItComes, pressSettled, settled } from './support/pressAsItComes.mjs';

const HARBOR = '!harbor:example.org';
const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const ME = '@robin:example.org';
const at = `/home/${HARBOR}`;
const live = { roomId: HARBOR, focus: { t: 'live' }, showHidden: false };

const TIDES = 'High tide is at noon';
const PIER = 'See you at the pier';
const QUICK = ['thumbsup', 'heart', 'joy', 'tada'].map((name) => `React with ${name}`);

/** The last message sent, without the ID the app made up for it. */
const sent = async (view) => {
  const { txnId, ...rest } = (await view.asked('timeline.send')).at(-1) ?? {};
  return rest;
};

const REPLIES = ['Reply', 'Reply in Thread'];

await mainViewSuite((check) => {
  check("a message's menu offers what can be done with it", { at }, async (view) => {
    const { page } = view;
    await view.openMenu(TIDES);
    assert.deepEqual(await view.offered(), [
      ...QUICK,
      'Add Reaction',
      'View Reactions',
      'Reply',
      'Reply in Thread',
      'Read Receipts',
      'Copy Text',
      'Hide media',
      'Copy Link',
      'Pin Message',
      'Delete',
      'Report',
    ]);
    await page.keyboard.press('Escape');
    await view.button('Copy Text').waitFor({ state: 'detached' });

    // One's own can be edited, and not reported.
    await view.press(PIER, 'Message options');
    await view.button('Copy Text').waitFor();
    assert.deepEqual(await view.offered(), [
      ...QUICK,
      'Add Reaction',
      'Reply',
      'Reply in Thread',
      'Edit Message',
      'Read Receipts',
      'Copy Text',
      'Copy Link',
      'Pin Message',
      'Delete',
    ]);
    // A press beside it closes it, and does nothing else.
    await page.mouse.click(700, 5);
    await view.button('Copy Text').waitFor({ state: 'detached' });

    // With Alt, the browser's own menu opens instead.
    await view.message(PIER).click({ button: 'right', modifiers: ['Alt'] });
    await page.waitForTimeout(150);
    assert.equal(await view.button('Copy Text').count(), 0);
  });

  check('the menu is worked with the arrow keys', { at }, async (view) => {
    const { page } = view;
    const focused = () =>
      page.evaluate(
        () =>
          document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.innerText
      );
    await view.openMenu(PIER);
    await page.keyboard.press('ArrowDown');
    const first = await focused();
    await page.keyboard.press('ArrowDown');
    assert.notEqual(await focused(), first);
    await page.keyboard.press('ArrowUp');
    assert.equal(await focused(), first);
    for (let step = 0; step < 12 && (await focused()) !== 'Reply'; step += 1) {
      await page.keyboard.press('ArrowDown');
    }
    await page.keyboard.press('Enter');
    await view.button('Cancel reply').waitFor();
  });

  check(
    'only what the room allows is offered',
    { at: '/home/!notices:example.org' },
    async (view) => {
      await view.openMenu('Gates close at six');
      const offered = await view.offered();
      for (const denied of [
        ...QUICK,
        ...REPLIES,
        'Add Reaction',
        'Pin Message',
        'Delete',
        'Edit Message',
      ]) {
        assert.ok(!offered.includes(denied), denied);
      }
      assert.ok(offered.includes('Report'));
      await view.page.keyboard.press('Escape');
      await view.page.getByText('You do not have permission to post in this room').waitFor();
      assert.equal(await view.button('Send').count(), 0);

      // The toolbar under the pointer offers no answer either.
      await view.message('Gates close at six').hover();
      await view.page.waitForTimeout(150);
      assert.equal(await view.timeline.getByRole('button', { name: /^Reply/ }).count(), 0);

      // Nor does a picture that stands with others.
      const picture = (id) => ({
        id,
        sender: '@ada:example.org',
        body: {
          t: 'message',
          eventType: 'm.room.message',
          content: {
            msgtype: 'm.image',
            body: `${id}.png`,
            url: `mxc://example.org/${id.slice(1)}`,
            info: { w: 80, h: 60 },
          },
        },
      });
      await view.world('push', '!notices:example.org', picture('$gate'), picture('$fence'));
      const options = view.timeline.getByRole('button', { name: 'Image options' });
      await eventually(() => options.count(), 2);
      await view.timeline.locator('[data-image-tile]').last().hover();
      await options.last().click();
      await view.over.getByRole('button', { name: 'Report' }).waitFor();
      const forPicture = await view.offered();
      REPLIES.forEach((denied) => assert.ok(!forPicture.includes(denied), denied));
    }
  );

  check('reactions are given, joined, taken back and looked at', { at }, async (view) => {
    const { page } = view;
    const thumbs = view.timeline.getByRole('button', { name: /^👍/ });
    const heart = view.timeline.getByRole('button', { name: /^❤️/ });
    assert.equal(await thumbs.getAttribute('aria-pressed'), 'false');

    await view.press(TIDES, 'React with heart');
    await heart.waitFor();
    assert.equal(await heart.getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await view.linesFrom(TIDES).then((lines) => lines.slice(0, 5)), [
      TIDES,
      '👍',
      '2',
      '❤️',
      '1',
    ]);

    await thumbs.click();
    await view.timeline.getByRole('button', { name: '👍 3', exact: true }).waitFor();
    assert.equal(await thumbs.getAttribute('aria-pressed'), 'true');
    // The press put its tooltip away: the pointer comes back for it.
    await page.mouse.move(700, 5);
    await thumbs.hover();
    await view.over
      .getByText('Bram Tenfold, Cleo Marsh and Robin Vale reacted with :thumbsup:')
      .waitFor();

    await heart.click();
    await heart.waitFor({ state: 'detached' });
    await view.askedFor(
      'timeline.react',
      { ...live, itemId: '$tides', key: '❤️', shortcode: 'heart' },
      { ...live, itemId: '$tides', key: '👍', join: true },
      { ...live, itemId: '$tides', key: '❤️', shortcode: 'heart', join: true }
    );

    // Someone else's arrives.
    await view.world('patch', HARBOR, '$pier', {
      reactions: [{ key: '🎉', senders: [{ userId: ADA, ts: 0, pending: false }] }],
    });
    await view.timeline.getByRole('button', { name: '🎉 1', exact: true }).waitFor();

    // Who reacted, with each of them.
    await thumbs.click({ button: 'right' });
    await view.over.getByText('Reacted with :thumbsup:').waitFor();
    await view.over.getByRole('tab', { name: '👍 3', selected: true }).waitFor();
    assert.deepEqual(await view.offered(), [
      'Close reactions',
      'Bram Tenfold',
      'Cleo Marsh',
      'Robin Vale',
    ]);
    await view.choose('Close reactions');
    await view.button('Close reactions').waitFor({ state: 'detached' });
    await view.act(TIDES, 'View Reactions');
    await view.over.getByText('Reacted with :thumbsup:').waitFor();
    await page.keyboard.press('Escape');
    await view.button('Close reactions').waitFor({ state: 'detached' });
  });

  check('the emoji picker is whole in the window, the first time too', { at }, async (view) => {
    const { page, over } = view;
    const search = over.getByRole('textbox', { name: 'Search or type a reaction' });
    const opens = async () => {
      await view.act(PIER, 'Add Reaction');
      await search.waitFor();
      // What stands around the search field and is as tall as the picker.
      const box = await search.evaluate((field) => {
        let around = field.getBoundingClientRect();
        for (let at = field; around.height < 400; at = at.parentElement) {
          around = at.getBoundingClientRect();
        }
        const { top, left, right, bottom } = around;
        return { top, left, right, bottom };
      });
      const { width, height } = page.viewportSize();
      const inside = box.top >= 0 && box.left >= 0 && box.right <= width && box.bottom <= height;
      assert.ok(inside, `out of the window: ${JSON.stringify(box)}`);
      return box;
    };
    const first = await opens();
    await page.keyboard.press('Escape');
    await search.waitFor({ state: 'detached' });
    assert.deepEqual(await opens(), first, 'the same place each time');
  });

  check('any emoji can be found and reacted with', { at }, async (view) => {
    const { page } = view;
    await view.act(PIER, 'Add Reaction');
    const search = view.over.getByRole('textbox', { name: 'Search or type a reaction' });
    await search.waitFor();
    await search.pressSequentially('rocket');
    await view.over.getByText('Search Results').waitFor();
    await view.over.getByRole('button', { name: 'rocket emoji', exact: true }).first().click();
    await view.timeline.getByRole('button', { name: '🚀 1', exact: true }).waitFor();
    await search.waitFor({ state: 'detached' });
    const [{ key, itemId }] = await view.asked('timeline.react');
    assert.deepEqual([key, itemId], ['🚀', '$pier']);

    // A reaction the homeserver refuses says so.
    await view.world('refuse', 'timeline.react');
    await view.press(TIDES, 'React with joy');
    await page.getByText('Your reaction was not sent: Not now.').waitFor();
    assert.equal(await view.timeline.getByRole('button', { name: /^😂 1/ }).count(), 0);
  });

  check('a reply quotes its message, and says what it answers', { at }, async (view) => {
    const { page } = view;
    await view.press(TIDES, 'Reply');
    await view.button('Cancel reply').waitFor();
    await eventually(() => page.getByText(TIDES, { exact: true }).count(), 2, 'quoted below');
    await view.ready();
    await page.keyboard.type('Then we wait');
    await page.keyboard.press('Enter');
    await view.sees(view.message('Then we wait'));
    assert.deepEqual(await sent(view), {
      ...live,
      replyTo: '$tides',
      content: {
        msgtype: 'm.text',
        body: 'Then we wait',
        format: 'org.matrix.custom.html',
        formatted_body: 'Then we wait',
        'm.mentions': { user_ids: [ADA] },
      },
    });
    await view.button('Cancel reply').waitFor({ state: 'detached' });
    await view.timeline.getByRole('button', { name: `Ada Quill ${TIDES}`, exact: true }).waitFor();

    // Double-clicking beside a message replies too; Escape and the cross drop it.
    const box = await view.message(PIER).boundingBox();
    await page.mouse.dblclick(box.x + 420, box.y + box.height / 2);
    await view.button('Cancel reply').waitFor();
    await view.ready();
    await page.keyboard.press('Escape');
    await view.button('Cancel reply').waitFor({ state: 'detached' });
    await view.act(PIER, 'Reply');
    await view.button('Cancel reply').click();
    await view.button('Cancel reply').waitFor({ state: 'detached' });
    await view.composer.click();
    await page.keyboard.type('On its own');
    await page.keyboard.press('Enter');
    await view.message('On its own').waitFor();
    assert.equal((await sent(view)).replyTo, undefined);
  });

  check('a reply in a thread opens it and is sent there', { at }, async (view) => {
    const { page } = view;
    await view.world('push', HARBOR, {
      id: '$root',
      sender: ADA,
      text: 'Who brings tools?',
      threadSummary: { count: 1, latest: { t: 'unavailable' } },
    });
    await view.world('push', HARBOR, {
      id: '$first',
      sender: BRAM,
      text: 'I have a saw',
      threadRoot: '$root',
    });
    await view.sees(view.message('Who brings tools?'));
    assert.equal(await view.message('I have a saw').count(), 0, 'its replies are not in the room');
    await view.button('1 reply').click();
    await view.sees(view.message('I have a saw'));
    assert.equal(await view.message(PIER).count(), 0);
    await view.composer.click();
    await page.keyboard.type('And I a drill');
    await page.keyboard.press('Enter');
    await view.sees(view.message('And I a drill'));
    const { focus, content } = await sent(view);
    assert.deepEqual(focus, { t: 'thread', rootId: '$root' });
    assert.equal(content.body, 'And I a drill');
    await page.goBack();
    await view.sees(view.message(PIER));
    assert.equal(await view.message('And I a drill').count(), 0);
  });

  check(
    'a right click meant for a message opens its menu wherever it is sent',
    { at },
    async (view) => {
      const { page } = view;
      await view.message(PIER).waitFor();
      /** What the browser sends to the list around the message, with the pointer on the message. */
      const sendAround = (init) =>
        page.evaluate(
          ([text, more]) => {
            const row = Array.from(document.querySelectorAll('[data-item-id]')).find((one) =>
              one.textContent.includes(text)
            );
            const { left, top, width, height } = row.getBoundingClientRect();
            return !row.parentElement.dispatchEvent(
              new PointerEvent('contextmenu', {
                bubbles: true,
                cancelable: true,
                clientX: left + width / 2,
                clientY: top + height / 2,
                ...more,
              })
            );
          },
          [PIER, init]
        );
      // One of the keyboard goes to what has the focus.
      assert.equal(await sendAround({ button: 0 }), false);
      assert.equal(
        await view.over.getByRole('button', { name: 'Copy Text', exact: true }).count(),
        0
      );
      assert.equal(await sendAround({ button: 2, pointerType: 'mouse' }), true);
      await view.over.getByRole('button', { name: 'Copy Text', exact: true }).waitFor();
      assert.ok((await view.offered()).includes('Edit Message'));
    }
  );

  check("one's own message is edited where it stands", { at }, async (view) => {
    const { page } = view;
    await view.act(PIER, 'Edit Message');
    await view.button('Save').waitFor();
    await page.keyboard.press('End');
    await page.keyboard.type(' at two');
    await page.keyboard.press('Enter');
    const edited = view.message('See you at the pier at two (edited)');
    await view.sees(edited);
    await view.button('Save').waitFor({ state: 'detached' });
    const [edit] = await view.asked('timeline.edit');
    assert.equal(edit.itemId, '$pier');
    assert.equal(edit.roomId, HARBOR);
    assert.deepEqual(edit.content, {
      msgtype: 'm.text',
      body: 'See you at the pier at two',
      'm.mentions': {},
    });

    // What it said before can be read, and put away again.
    await edited.click({ button: 'right' });
    await view.choose('Show earlier content');
    await view.message(PIER).waitFor();
    await edited.click({ button: 'right' });
    await view.choose('Hide earlier content');
    await view.message(PIER).waitFor({ state: 'detached' });

    // Up in the empty composer edits the newest; Escape leaves it as it is.
    await view.composer.click();
    await page.keyboard.press('ArrowUp');
    await view.button('Save').waitFor();
    await page.keyboard.type(' or three');
    await page.keyboard.press('Escape');
    await view.button('Save').waitFor({ state: 'detached' });
    await view.sees(edited);
    assert.equal((await view.asked('timeline.edit')).length, 1);
  });

  // In a private window WebKit keeps no files on the device, where what is to
  // be sent waits: it is sent from the page then.
  check('a file is sent, and what is written after it', { at }, async (view) => {
    const { page } = view;
    const send = async (name) => {
      const chooser = page.waitForEvent('filechooser');
      await view.button('Attach').click();
      await (
        await chooser
      ).setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('oak and elm') });
      await page.getByText(name).first().waitFor();
      await view.composer.click();
      await page.keyboard.press('Enter');
    };
    await send('beams.txt');
    await eventually(
      async () => (await view.asked('timeline.sendAttachment')).map(({ filename }) => filename),
      ['beams.txt']
    );
    await page.keyboard.type('That is all we have');
    await page.keyboard.press('Enter');
    await view.message('That is all we have').waitFor();
    assert.equal((await sent(view)).content.body, 'That is all we have');
    await send('planks.txt');
    await eventually(
      async () => (await view.asked('timeline.sendAttachment')).map(({ filename }) => filename),
      ['beams.txt', 'planks.txt']
    );
    await view.timeline.getByText('planks.txt').first().waitFor();
  });

  // Without a question before the page goes: nothing is lost.
  check('what waits to be sent is sent after a reload, its file too', { at }, async (view) => {
    const { page } = view;
    const questions = [];
    page.on('dialog', (dialog) => {
      questions.push(dialog.type());
      dialog.accept();
    });
    await view.world('hold', 'timeline.sendAttachment');
    const chooser = page.waitForEvent('filechooser');
    await view.button('Attach').click();
    await (
      await chooser
    ).setFiles({ name: 'beams.txt', mimeType: 'text/plain', buffer: Buffer.from('oak and elm') });
    await page.getByText('beams.txt').first().waitFor();
    await view.composer.click();
    await page.keyboard.press('Enter');
    await eventually(async () => (await view.asked('timeline.sendAttachment')).length, 1);
    await page.keyboard.type('That is all we have');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    assert.deepEqual(await view.asked('timeline.send'), [], 'it waits for the file');

    await page.reload();
    await view.message('That is all we have').waitFor();
    assert.deepEqual(questions, []);
    const [file, ...more] = await view.asked('timeline.sendAttachment');
    assert.deepEqual(more, []);
    assert.equal(file.filename, 'beams.txt');
    assert.equal(file.mimeType, 'text/plain');
    const [bytes] = await page.evaluate(() => window.mockBackend.staged());
    assert.equal(Buffer.from(bytes).toString(), 'oak and elm');
  });

  check('an edit that is refused keeps its text to try again', { at }, async (view) => {
    const { page } = view;
    await view.press(PIER, 'Edit message');
    await view.button('Save').waitFor();
    await view.world('refuse', 'timeline.edit');
    await page.keyboard.press('End');
    await page.keyboard.type(' again');
    await view.button('Save').click();
    await page.getByText('Failed to save edit').waitFor();
    await view.world('allow', 'timeline.edit');
    await view.button('Save').click();
    await view.sees(view.message('See you at the pier again (edited)'));
    assert.deepEqual(
      (await view.asked('timeline.edit')).map(({ content }) => content.body),
      ['See you at the pier again', 'See you at the pier again']
    );
  });

  check('a message is deleted once it is confirmed, with its reason', { at }, async (view) => {
    const { page, over } = view;
    await view.act(PIER, 'Delete');
    await over.getByText('You can’t undo this.').waitFor();
    await page.keyboard.press('Escape');
    await over.getByText('You can’t undo this.').waitFor({ state: 'detached' });
    assert.deepEqual(await view.asked('timeline.redact'), []);

    await view.world('refuse', 'timeline.redact');
    await view.act(TIDES, 'Delete');
    await over.getByRole('textbox').fill('Wrong day');
    await view.choose('Delete');
    await over.getByText('Couldn’t delete the message. Try again.').waitFor();
    assert.equal(await view.message(TIDES).count(), 1, 'refused, it is still there');
    await view.world('allow', 'timeline.redact');
    await over.getByRole('textbox').press('Enter');
    await over.getByRole('textbox').waitFor({ state: 'detached' });
    await view.sees(view.message('This message has been deleted. Wrong day'));
    assert.equal(await view.message(TIDES).count(), 0);
    assert.equal(await view.timeline.getByRole('button', { name: /^👍/ }).count(), 0);
    const ask = { ...live, itemId: '$tides', reason: 'Wrong day' };
    await view.askedFor('timeline.redact', ask, ask);

    // This device still has the words, for whoever wants to see them.
    await view.message('This message has been deleted. Wrong day').click({ button: 'right' });
    await view.choose('Show earlier content');
    await view.message(TIDES).waitFor();

    await view.act(PIER, 'Delete');
    await view.choose('Delete');
    await view.sees(view.message('This message has been deleted'));
    assert.deepEqual((await view.asked('timeline.redact')).at(-1), { ...live, itemId: '$pier' });
  });

  check(
    'text and link are copied, pins kept, receipts and source read',
    {
      at,
      settings: { developerTools: true },
    },
    async (view) => {
      const { page, over } = view;
      await view.act(TIDES, 'Copy Text');
      await view.copies(TIDES);
      await view.act(TIDES, 'Copy Link');
      await view.copies(`https://matrix.to/#/${HARBOR}/$tides?via=example.org`);

      // A menu that opened before the app was told of the last change offers the
      // same as before, for as long as it is open.
      const pins = async (item) => {
        const offers = async () => {
          await view.openMenu(TIDES);
          if ((await view.offered()).includes(item)) return true;
          await page.keyboard.press('Escape');
          await view.button('Copy Text').waitFor({ state: 'detached' });
          return false;
        };
        await eventually(offers, true, item);
        await view.choose(item);
      };
      await pins('Pin Message');
      const tides = (pinned) => ({ roomId: HARBOR, eventId: '$tides', pinned });
      await view.askedFor('room.setPinned', tides(true));
      await pins('Unpin Message');
      await view.askedFor('room.setPinned', tides(true), tides(false));
      await view.world('refuse', 'room.setPinned');
      await pins('Pin Message');
      await page.getByText('The message was not pinned: Not now.').waitFor();

      await view.world('patch', HARBOR, '$pier', { receipts: [{ userId: BRAM, ts: 0 }] });
      await view.act(PIER, 'Read Receipts');
      await over.getByText('Seen by').waitFor();
      await over.getByText('Bram Tenfold').waitFor();
      await page.keyboard.press('Escape');
      await over.getByText('Seen by').waitFor({ state: 'detached' });

      await view.act(TIDES, 'View Source');
      await over.getByText('"event_id": "$tides"').waitFor();
      await page.keyboard.press('Escape');
      await over.getByText('Source Code').waitFor({ state: 'detached' });
    }
  );

  check('a message is reported to the homeserver', { at }, async (view) => {
    const { over } = view;
    await view.act(TIDES, 'Report');
    await over.getByRole('textbox').fill('Not nice');
    await view.choose('Report');
    await eventually(
      async () => (await view.asked('raw.request')).filter(({ method }) => method === 'POST'),
      [
        {
          method: 'POST',
          path: `/_matrix/client/v3/rooms/${encodeURIComponent(HARBOR)}/report/%24tides`,
          body: { reason: 'Not nice', score: -100 },
        },
      ]
    );
  });

  check(
    'a message that is not sent says so, and is sent again or dropped',
    { at },
    async (view) => {
      const failed = { t: 'failed', reason: { t: 'other' }, error: '' };
      await view.world(
        'push',
        HARBOR,
        { id: 'one', eventId: null, sender: ME, text: 'Never left', sendState: failed },
        { id: 'two', eventId: null, sender: ME, text: 'Nor did this', sendState: failed },
        { id: 'three', eventId: null, sender: ME, text: 'Leave this one', sendState: failed },
        {
          id: 'four',
          eventId: null,
          sender: ME,
          text: 'On its way',
          sendState: { t: 'pending', since: (await view.page.evaluate(() => Date.now())) - 60_000 },
        }
      );
      await view.sees(view.message('On its way'));
      assert.equal(
        (await view.lines()).filter((line) => line.startsWith('Failed to send')).length,
        3
      );
      await view.openMenu('Never left');
      assert.deepEqual(await view.offered(), ['Resend', 'Delete', 'Edit Message', 'Copy Text']);
      await view.choose('Resend');
      await view.askedFor('timeline.retry', { ...live, itemId: 'one' });
      await view.button('Retry').first().click();
      await view.askedFor('timeline.retry', { ...live, itemId: 'one' }, { ...live, itemId: 'two' });
      await eventually(() => view.button('Delete').count(), 1, 'one is left unsent');
      await pressSettled(view.button('Delete'));
      await view.message('Leave this one').waitFor({ state: 'detached' });

      assert.ok(
        (await view.lines()).some((line) => line.startsWith('Waiting for your homeserver'))
      );
      await view.button('Cancel').click();
      await view.message('On its way').waitFor({ state: 'detached' });
      await view.askedFor(
        'timeline.cancel',
        { ...live, itemId: 'three' },
        { ...live, itemId: 'four' }
      );
      await view.sees(view.message('Never left'));
    }
  );

  check('a press made before the messages moved deletes none', { at }, async (view) => {
    await view.world('push', HARBOR, {
      id: 'one',
      eventId: null,
      sender: ME,
      text: 'Never left',
      sendState: { t: 'failed', reason: { t: 'other' }, error: '' },
    });
    await view.sees(view.message('Never left'));
    await settled(view.page);
    // Another message pushes it up.
    await pressAsItComes(
      view.page,
      'Delete',
      `window.world.push('${HARBOR}', { id: 'two', eventId: '$two', sender: '@ada:example.org', text: 'Just in' })`,
      true
    );
    await settled(view.page);
    assert.deepEqual(await view.asked('timeline.cancel'), []);
    // Nor in the moment in which the browser tells of the move.
    await view.button('Delete').evaluate((button, room) => {
      const { left, top, right, bottom } = button.getBoundingClientRect();
      const { clientWidth, clientHeight } = document.documentElement;
      const gaps = [top, clientWidth - right, clientHeight - bottom, left];
      const rootMargin = gaps.map((gap) => `${4 - gap}px`).join(' ');
      return new Promise((resolve) => {
        let told = 0;
        const observer = new IntersectionObserver(
          () => {
            told += 1;
            if (told === 1) {
              window.world.push(room, {
                id: 'three',
                eventId: '$three',
                sender: '@ada:example.org',
                text: 'And another',
              });
              return;
            }
            observer.disconnect();
            button.click();
            resolve();
          },
          { rootMargin, threshold: 1 }
        );
        observer.observe(button);
      });
    }, HARBOR);
    await settled(view.page);
    assert.deepEqual(await view.asked('timeline.cancel'), []);
    await pressSettled(view.button('Delete'));
    await view.message('Never left').waitFor({ state: 'detached' });
  });

  /** Asks for a message that failed to be sent again, and leaves that unanswered. */
  const retryUnanswered = async (view) => {
    await view.world('push', HARBOR, {
      id: 'one',
      eventId: null,
      sender: ME,
      text: 'Never left',
      sendState: { t: 'failed', reason: { t: 'other' }, error: '' },
    });
    await view.world('hold', 'timeline.retry');
    await view.sees(view.message('Never left'));
    await view.button('Retry').click();
    await view.askedFor('timeline.retry', { ...live, itemId: 'one' });
  };
  const SAID = /^(Failed to (resend|cancel) the message|Too late to cancel)/;
  [
    { from: 'its line', call: (view) => pressSettled(view.button('Delete')) },
    { from: 'its menu', call: (view) => view.act('Never left', 'Delete') },
  ].forEach(({ from, call }) => {
    check(
      `a message called back from ${from} while it is sent again is gone`,
      { at },
      async (view) => {
        await retryUnanswered(view);
        await call(view);
        await view.askedFor('timeline.cancel', { ...live, itemId: 'one' });
        await view.message('Never left').waitFor({ state: 'detached' });
        await view.world('release', 'timeline.retry');
        // Whatever would still be said, or come back, has had the time to.
        await view.page.waitForTimeout(500);
        assert.equal(await view.page.getByText(SAID).count(), 0, 'nothing is said of it');
        assert.equal(await view.message('Never left').count(), 0);
        await view.askedFor('timeline.retry', { ...live, itemId: 'one' });
      }
    );

    check(
      `a message called back from ${from} that went meanwhile stays, and it is said`,
      { at },
      async (view) => {
        await retryUnanswered(view);
        await view.world('hold', 'timeline.cancel');
        await call(view);
        await view.askedFor('timeline.cancel', { ...live, itemId: 'one' });
        await view.sees(view.message('Never left'), 'nothing is gone before the answer');
        await view.world('release', 'timeline.retry');
        await view.button('Retry').waitFor({ state: 'detached' });
        await view.world('release', 'timeline.cancel');
        await view.page
          .getByText('Too late to cancel: the message was already being sent', { exact: true })
          .waitFor();
        await view.sees(view.message('Never left'));
        assert.deepEqual(
          (await view.world('eventsOf', HARBOR)).at(-1).eventId,
          '$retried-one',
          'it is sent'
        );
        assert.deepEqual(await view.asked('timeline.redact'), []);
      }
    );
  });

  check(
    'a room linked, undone and redone keeps the servers that can find it',
    { at },
    async (view) => {
      const { page, composer } = view;
      const link = composer.getByText('#Garden Club', { exact: true });
      const servers = composer.locator('[data-via="example.org"]');
      // The backend names them only once the room is picked.
      await view.world('hold', 'room.via');
      await composer.click();
      await page.keyboard.type('Notes go in #Garden');
      await page
        .locator('div[tabindex="-1"]', { has: page.getByText('Rooms', { exact: true }) })
        .getByRole('button', { name: 'Garden Club' })
        .click();
      await link.waitFor();
      assert.equal(await servers.count(), 0);
      await view.world('release', 'room.via');
      await servers.waitFor();
      // The editor goes by the system for undo and by the browser's name for redo.
      const [undo, redo] = await page.evaluate(() => [
        /Mac/.test(navigator.platform) ? 'Meta+z' : 'Control+z',
        /Mac OS X/.test(navigator.userAgent) ? 'Meta+Shift+z' : 'Control+Shift+z',
      ]);
      await page.keyboard.press(undo);
      await link.waitFor({ state: 'detached' });
      await page.keyboard.press(redo);
      await link.waitFor();
      await page.keyboard.type('from now on');
      await page.keyboard.press('Enter');
      await eventually(async () => {
        const { formatted_body: html = '' } = (await sent(view)).content ?? {};
        return /href="[^"]*"/.exec(html)?.[0];
      }, 'href="https://matrix.to/#/!garden:example.org?via=example.org"');
    }
  );

  check("a sender's name mentions them, their picture shows who they are", { at }, async (view) => {
    const { page, over } = view;
    const ada = view.timeline.getByRole('button', { name: 'Ada Quill', exact: true }).last();
    await ada.click();
    await view.composer.getByText('@Ada Quill').waitFor();
    await page.keyboard.type('look');
    await page.keyboard.press('Enter');
    await eventually(async () => (await sent(view)).content?.['m.mentions'], { user_ids: [ADA] });
    await ada.click({ button: 'right' });
    await view.over.getByText(ADA, { exact: true }).waitFor();
    await over.getByRole('button', { name: 'Message', exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await over.getByText(ADA, { exact: true }).waitFor({ state: 'detached' });
  });
});
