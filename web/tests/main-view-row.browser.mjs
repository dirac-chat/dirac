// The row of a message in the whole app, on the mock backend: what happens to
// it, its menu, its editor and its lists while its message or the room changes,
// how it is worked with the keyboard alone, and how it holds long and odd names,
// many reactions, both themes and every width. What is on the screen must not
// be drawn anew or move because something else arrives, and what was opened on
// a message must stay that message's.

import assert from 'node:assert/strict';
import { drawnPicture } from './support/drawnPicture.mjs';
import { eventually, mainViewSuite, TAB } from './support/mainView.mjs';

const HARBOR = '!harbor:example.org';
const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const CLEO = '@cleo:example.org';
const ME = '@robin:example.org';
const at = `/home/${HARBOR}`;
const live = { roomId: HARBOR, focus: { t: 'live' }, showHidden: false };

const TIDES = 'High tide is at noon';
const PIER = 'See you at the pier';

const reacted = (key, ...who) => ({
  key,
  senders: who.map((userId) => ({ userId, ts: 0, pending: false })),
});
const words = (body, more = {}) => ({
  t: 'message',
  eventType: 'm.room.message',
  content: { msgtype: 'm.text', body, ...more },
});
const redacted = { reactions: [], body: { t: 'redacted' }, canReply: false, editable: false };

const rowOf = (view, id) => view.timeline.locator(`[data-item-id="${id}"]`);

/** Selects the start of a message's words with the mouse, and tells them. */
const selectStart = async (view, text) => {
  const box = await view.message(text).boundingBox();
  await view.page.mouse.move(box.x + 1, box.y + box.height / 2);
  await view.page.mouse.down();
  await view.page.mouse.move(box.x + 90, box.y + box.height / 2, { steps: 5 });
  await view.page.mouse.up();
  return view.page.evaluate(() => String(window.getSelection()));
};

/** What has the focus: its name, or the message it is the row of. */
const focused = (view) =>
  view.page.evaluate(() => {
    const element = document.activeElement;
    return (
      element?.getAttribute('data-item-id') ??
      element?.getAttribute('data-editable-name') ??
      element?.getAttribute('aria-label') ??
      element?.innerText?.trim()
    );
  });

/**
 * Whether the words of a line, from the one it names, stand one after the
 * other from left to right.
 */
const runsOn = (line, from) =>
  line.evaluate((element, start) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const places = [];
    let begun = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (const { 0: word, index } of (node.nodeValue ?? '').matchAll(/\S+/g)) {
        begun ||= word === start;
        if (!begun) continue;
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + word.length);
        places.push(range.getBoundingClientRect().left);
      }
    }
    return places.length > 1 && places.every((x, at) => at === 0 || x > places[at - 1]);
  }, from);

/** Remembers everything the rows are made of, to tell later what is new or gone. */
const remember = (view) =>
  view.page.evaluate(() => {
    window.parts = new Set(document.querySelectorAll('[data-item-id], [data-item-id] *'));
  });

/** What was drawn anew since, and what went. */
const redrawn = async (view) => {
  await view.page.waitForTimeout(150);
  return view.page.evaluate(() => ({
    gone: [...window.parts].filter((part) => !part.isConnected).length,
    fresh: [...document.querySelectorAll('[data-item-id] *')]
      .filter((part) => !window.parts.has(part))
      .map((part) => part.textContent),
  }));
};

/** Where each item of the open menu stands. */
const places = (view) =>
  view.over.getByRole('button').evaluateAll((all) =>
    all.map((one) => {
      const { x, y } = one.getBoundingClientRect();
      const name = one.getAttribute('aria-label') ?? one.innerText;
      return `${name} ${Math.round(x)},${Math.round(y)}`;
    })
  );

/** Brings the focus to a button of the row that has it, with Tab alone. */
const tabTo = async (view, name) => {
  for (let step = 0; step < 14; step += 1) {
    if ((await focused(view)) === name) return;
    await view.page.keyboard.press(TAB);
  }
  assert.fail(`no ${name} with Tab`);
};

await mainViewSuite((check) => {
  // --- While its message changes --------------------------------------------

  check('the list of reactions follows its message', { at }, async (view) => {
    const { over } = view;
    const tab = (name) => over.getByRole('tab', { name, exact: true });
    const people = async () =>
      (await view.offered()).filter((name) => !['Close reactions'].includes(name));
    await view.act(TIDES, 'View Reactions');
    await tab('👍 2').waitFor();
    assert.deepEqual(await people(), ['Bram Tenfold', 'Cleo Marsh']);

    // Someone takes theirs back, and more give another one. The chosen one
    // stays chosen, and stays first, though the other is given more now.
    await view.world('patch', HARBOR, '$tides', {
      reactions: [reacted('🎉', ADA, BRAM, CLEO), reacted('👍', BRAM)],
    });
    await over.getByRole('tab', { name: '👍 1', exact: true, selected: true }).waitFor();
    assert.deepEqual(await over.getByRole('tab').allInnerTexts(), ['👍\n1', '🎉\n3']);
    assert.deepEqual(await people(), ['Bram Tenfold']);

    // The chosen one goes: the others are still there to look at.
    await view.world('patch', HARBOR, '$tides', { reactions: [reacted('🎉', ADA, CLEO)] });
    await over.getByRole('tab', { name: '🎉 2', exact: true, selected: true }).waitFor();
    await over.getByText('Reacted with :tada:').waitFor();
    assert.deepEqual(await people(), ['Ada Quill', 'Cleo Marsh']);

    // The message is deleted, and its reactions with it.
    await view.world('patch', HARBOR, '$tides', redacted);
    await over.getByText('No Reactions').waitFor();
    assert.deepEqual(await people(), []);
    await view.choose('Close reactions');
    await tab('🎉 2').waitFor({ state: 'detached' });
  });

  check('an open menu stays in place while its message changes', { at }, async (view) => {
    const { page } = view;
    // The first reaction arrives: no item for it pushes the others down.
    await view.openMenu(PIER);
    const before = await places(view);
    await view.world('patch', HARBOR, '$pier', { reactions: [reacted('🎉', ADA)] });
    await view.timeline.getByRole('button', { name: '🎉 1' }).waitFor({ state: 'attached' });
    await view.world('push', HARBOR, { id: '$news', sender: BRAM, text: 'News' });
    await view.message('News').waitFor({ state: 'attached' });
    assert.deepEqual(await places(view), before);

    // What it does is done with the message as it is now.
    await view.world('patch', HARBOR, '$pier', { body: words('See you at the quay') });
    await view.message('See you at the quay').waitFor({ state: 'attached' });
    assert.deepEqual(await places(view), before);
    await view.choose('Copy Text');
    await view.copies('See you at the quay');

    // Opened again, it offers what there is.
    await view.openMenu('See you at the quay');
    assert.ok((await view.offered()).includes('View Reactions'));
    await page.keyboard.press('Escape');
    await view.button('Copy Text').waitFor({ state: 'detached' });
  });

  check('the text of a message is copied as it shows', { at }, async (view) => {
    const cases = [
      ['two lines', 'One line\nand the next\n\n', undefined, 'One line\nand the next'],
      [
        'paragraphs and lists',
        'Said otherwise',
        '<p>Bring   <b>both</b>:</p>\n<ol start="9"><li>rope</li><li>oars<ul><li>long</li><li>short</li></ul></li></ol><p>and<br>water</p>\n',
        'Bring both:\n\n9. rope\n10. oars\n    - long\n    - short\n\nand\nwater',
      ],
      [
        'code and a quote',
        'Said otherwise',
        '<blockquote><p>It leaks</p></blockquote><pre><code>if wet:\n    bail()\n</code></pre>Use <code>bail</code>',
        '> It leaks\n\nif wet:\n    bail()\n\nUse bail',
      ],
      [
        'links, a name and an emoji',
        'Said otherwise',
        '<a href="https://example.org/tides">the tides</a>, <a href="https://matrix.to/#/@bram:example.org">someone</a> <img data-mx-emoticon src="mxc://example.org/wave" alt=":wave:">!',
        'the tides, @Bram Tenfold :wave:!',
      ],
      [
        'a table',
        'Said otherwise',
        '<table><tr><th></th><th>High</th></tr><tr><td>Noon</td><td>4 m</td></tr></table>',
        '\tHigh\nNoon\t4 m',
      ],
      [
        'a spoiler and a closed section',
        'Said otherwise',
        'It is <span data-mx-spoiler="the end">sunk</span><details><summary>More</summary>much more</details>',
        'It is [Spoiler: the end]\nMore',
      ],
      ['nothing that can be shown', 'Said plainly', '<script>1</script>', 'Said plainly'],
    ];
    for (const [index, [what, body, formatted, copied]] of cases.entries()) {
      const id = `$copy${index}`;
      const html = formatted && { format: 'org.matrix.custom.html', formatted_body: formatted };
      await view.world('push', HARBOR, { id, sender: ADA, body: words(body, html) });
      // Beside its text: a link in it has a menu of its own.
      await rowOf(view, id).click({ button: 'right', position: { x: 6, y: 6 } });
      await view.choose('Copy Text');
      await view.copies(copied, what);
    }

    // It says who does something, whom the copy leaves out as it does the sender.
    await view.world('push', HARBOR, {
      id: '$waves',
      sender: ADA,
      body: words('waves', { msgtype: 'm.emote' }),
    });
    await rowOf(view, '$waves').getByText('waves').click({ button: 'right' });
    await view.choose('Copy Text');
    await view.copies('waves');
  });

  check('a name keeps to its own place in a line', { at }, async (view) => {
    const { page } = view;
    // One that runs from the right on purpose, and one with a sign that turns what follows.
    for (const [index, name] of ['דוד 2', 'Dov \u202EAshby', 'Dov \u2067Ashby'].entries()) {
      await view.world('setMembers', HARBOR, [{ userId: BRAM, displayName: name }]);
      const id = `$joined${index}`;
      await view.world('push', HARBOR, {
        id,
        sender: BRAM,
        body: {
          t: 'membership',
          userId: BRAM,
          change: 'joined',
          content: { membership: 'join', displayname: name },
          prevContent: null,
        },
      });
      const line = rowOf(view, id).getByText('joined the room');
      assert.ok(await runsOn(line, 'joined'), `the line of ${JSON.stringify(name)}`);

      await view.world('type', HARBOR, [BRAM]);
      const typing = page.getByTestId('room-view-typing').getByText('is typing...').locator('..');
      assert.ok(await runsOn(typing, 'is'), `the typing of ${JSON.stringify(name)}`);
      await view.world('type', HARBOR, []);

      await view.world('patch', HARBOR, '$pier', { reactions: [reacted('🎉', BRAM)] });
      await view.timeline.getByRole('button', { name: '🎉 1' }).hover();
      const tooltip = page.getByText('reacted with').locator('..');
      assert.ok(await runsOn(tooltip, 'reacted'), `the reaction of ${JSON.stringify(name)}`);
      await page.mouse.move(0, 0);
      await tooltip.waitFor({ state: 'detached' });
    }
  });

  check('the words of a reaction are told from its count', { at }, async (view) => {
    const { page, timeline } = view;
    await view.world('patch', HARBOR, '$pier', {
      reactions: [reacted('👍 250', ADA), reacted('', BRAM), reacted('👍', CLEO)],
    });
    const words = timeline.getByRole('button', { name: '“👍 250”, 1', exact: true });
    const nothing = timeline.getByRole('button', { name: 'No text, 1', exact: true });
    const emoji = timeline.getByRole('button', { name: '👍 1', exact: true });
    await emoji.waitFor();
    assert.equal(await nothing.innerText(), 'No text\n1');

    // A line from edge to edge stands between them, and only where there are words.
    const line = (button) =>
      button.evaluate((element) => {
        const outer = element.getBoundingClientRect();
        const [text, between, count] = Array.from(element.children, (part) =>
          part.getBoundingClientRect()
        );
        return (
          !!count &&
          between.width >= 1 &&
          outer.height - between.height <= 2.5 &&
          text.right < between.left &&
          between.right < count.left
        );
      });
    assert.deepEqual(
      [await line(words), await line(nothing), await line(emoji)],
      [true, true, false]
    );

    await nothing.hover();
    await page.getByText('reacted with no text').waitFor();
    await nothing.click({ button: 'right' });
    await view.over.getByText('Reacted with no text', { exact: true }).waitFor();
  });

  check('a message sent while its menu is open moves nothing in it', { at }, async (view) => {
    const since = await view.page.evaluate(() => Date.now());
    await view.world('push', HARBOR, {
      id: 'mine',
      eventId: null,
      sender: ME,
      text: 'On its way',
      sendState: { t: 'pending', since },
    });
    await view.openMenu('On its way');
    const before = await places(view);
    assert.deepEqual(await view.offered(), ['Cancel Sending', 'Edit Message', 'Copy Text']);
    await view.world('patch', HARBOR, 'mine', { eventId: '$mine', sendState: null });
    await rowOf(view, 'mine').and(view.page.locator('[data-message-id="$mine"]')).waitFor();
    // A press meant for "Cancel Sending" must not land on a reaction.
    assert.deepEqual(await places(view), before);
    await view.choose('Copy Text');
    await view.copies('On its way');
    assert.deepEqual(await view.asked('timeline.react'), []);
    await view.openMenu('On its way');
    assert.ok((await view.offered()).includes('Copy Link'));
  });

  check(
    'what an open menu offers for an unsent message ends once it is sent',
    { at },
    async (view) => {
      const pending = { t: 'pending', since: await view.page.evaluate(() => Date.now()) };
      const failed = { t: 'failed', reason: { t: 'forbidden' }, error: 'You cannot write here.' };
      const cases = [
        ['one', 'Left at last', pending, 'Cancel Sending'],
        ['two', 'Left on the second try', failed, 'Resend'],
        ['three', 'Left all the same', failed, 'Delete'],
      ];
      for (const [id, text, sendState, item] of cases) {
        await view.world('push', HARBOR, { id, eventId: null, sender: ME, text, sendState });
        await view.openMenu(text);
        // The press was meant for what stood there when the menu was opened.
        const { x, y, width, height } = await view.over
          .getByRole('button', { name: item, exact: true })
          .boundingBox();
        await view.world('patch', HARBOR, id, { eventId: `$${id}`, sendState: null });
        await rowOf(view, id)
          .and(view.page.locator(`[data-message-id="$${id}"]`))
          .waitFor();
        await view.page.mouse.click(x + width / 2, y + height / 2);
        await view.button('Copy Text').waitFor({ state: 'detached' });
        await view.page.waitForTimeout(200);
        await view.sees(view.message(text));
        assert.equal(await view.page.getByText('Too late to cancel').count(), 0);
      }
      for (const act of ['timeline.cancel', 'timeline.retry', 'timeline.redact']) {
        assert.deepEqual(await view.asked(act), [], act);
      }
    }
  );

  check('a picture among others keeps its own menu in place', { at }, async (view) => {
    const picture = (id) => ({
      id,
      sender: ADA,
      body: {
        t: 'message',
        eventType: 'm.room.message',
        content: { msgtype: 'm.image', body: `${id}.png`, info: { w: 80, h: 60 } },
      },
    });
    await view.world('push', HARBOR, picture('$dock'), picture('$quay'));
    const tiles = view.timeline.locator('[data-image-tile]');
    await eventually(() => tiles.count(), 2);
    await tiles.last().click({ button: 'right' });
    await view.button('Report').waitFor();
    const before = await places(view);
    await view.world('patch', HARBOR, '$quay', { reactions: [reacted('🎉', BRAM)] });
    await view.timeline.getByRole('button', { name: '🎉 1' }).waitFor({ state: 'attached' });
    assert.deepEqual(await places(view), before);
    await view.choose('React with heart');
    await view.askedFor('timeline.react', {
      ...live,
      itemId: '$quay',
      key: '❤️',
      shortcode: 'heart',
    });
  });

  check(
    'on a phone, the sheet of a message holds still, and goes with the message',
    { at, phone: true, chromium: 'touches through its developer protocol' },
    async (view) => {
      const { page } = view;
      const sheet = page.getByRole('dialog');
      await view.sees(view.message(PIER));
      const touch = await page.context().newCDPSession(page);
      const box = await view.message(PIER).boundingBox();
      const point = { x: box.x + 20, y: box.y + box.height / 2 };
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await sheet.getByRole('button', { name: 'Copy Text' }).waitFor();
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const offered = await sheet.getByRole('button').allInnerTexts();
      await view.world('patch', HARBOR, '$pier', { reactions: [reacted('🎉', ADA)] });
      await view.timeline.locator('[data-reaction-key="🎉"]').waitFor({ state: 'attached' });
      assert.deepEqual(await sheet.getByRole('button').allInnerTexts(), offered);
      await view.world('patch', HARBOR, '$pier', redacted);
      await sheet.waitFor({ state: 'detached' });
      // Closing it does not leave the room, as Back would.
      await page.waitForTimeout(400);
      await view.sees(view.message(TIDES));
    }
  );

  check('the menu of a message that is deleted closes', { at }, async (view) => {
    await view.openMenu(TIDES);
    await view.world('patch', HARBOR, '$tides', redacted);
    await view.button('Copy Link').waitFor({ state: 'detached' });

    // So does one of a message that is gone altogether, and another opens.
    await view.openMenu(PIER);
    await view.world('remove', HARBOR, '$pier');
    await view.button('Copy Link').waitFor({ state: 'detached' });
    await view.world('push', HARBOR, { id: '$news', sender: BRAM, text: 'News' });
    await view.act('News', 'Copy Text');
    await view.copies('News');
  });

  check('an edit goes on while the room does, and stays with its message', { at }, async (view) => {
    const { page } = view;
    await view.act(PIER, 'Edit Message');
    const editor = view.timeline.locator('[contenteditable="true"]');
    await editor.waitFor();
    await page.keyboard.type(' today');
    await view.world('patch', HARBOR, '$pier', { reactions: [reacted('🎉', ADA)] });
    const news = Array.from({ length: 30 }, (_, index) => ({
      id: `$news${index}`,
      sender: BRAM,
      text: `News ${index}`,
    }));
    await view.world('push', HARBOR, ...news);
    await view.world('interrupt', HARBOR);
    await view.world('resume', HARBOR);
    await view.message('News 29').waitFor({ state: 'attached' });
    assert.equal((await editor.innerText()).trim(), `${PIER} today`);
    // Where the caret is, what is typed goes on.
    await page.keyboard.type(' at six');
    await page.keyboard.press('Enter');
    await editor.waitFor({ state: 'detached' });
    const [edit] = await view.asked('timeline.edit');
    assert.equal(edit.itemId, '$pier');
    assert.equal(edit.content.body, `${PIER} today at six`);
  });

  check('an edit ends, and says why, when its message is deleted', { at }, async (view) => {
    await view.act(PIER, 'Edit Message');
    const editor = view.timeline.locator('[contenteditable="true"]');
    await editor.waitFor();
    await view.page.keyboard.type(' today');
    await view.world('patch', HARBOR, '$pier', redacted);
    await editor.waitFor({ state: 'detached' });
    await view.page
      .getByText('The message was deleted. Your text is now in the message box.')
      .waitFor();
    assert.deepEqual(await view.asked('timeline.edit'), []);
  });

  check(
    'the source of a message that comes late opens over nothing else',
    { at, settings: { developerTools: true } },
    async (view) => {
      const { page, over } = view;
      await view.world('hold', 'event.raw');
      // It is there at once, says that it is reading, and can be closed.
      await view.act(TIDES, 'View Source');
      await over.getByText('Source Code').waitFor({ timeout: 3000 });
      await view.choose('Close');
      await over.getByText('Source Code').waitFor({ state: 'detached' });

      await view.act(PIER, 'Delete');
      const reason = over.getByRole('textbox');
      await reason.fill('Wrong pier');
      await view.world('release', 'event.raw');
      await page.waitForTimeout(400);
      assert.equal(await reason.inputValue(), 'Wrong pier');
      assert.equal(await over.getByText('Source Code').count(), 0);
      await over.getByRole('button', { name: 'Delete', exact: true }).click();
      await view.askedFor('timeline.redact', { ...live, itemId: '$pier', reason: 'Wrong pier' });

      await view.act(TIDES, 'View Source');
      await over.getByText('"event_id"').waitFor();
      await view.choose('Copy All');
      await eventually(
        () => page.evaluate(() => JSON.parse(window.copied ?? '{}').event_id),
        '$tides'
      );
    }
  );

  check(
    'what is not copied from the source or a line of the room says so',
    { at, settings: { developerTools: true } },
    async (view) => {
      const { page, over } = view;
      await view.world('push', HARBOR, {
        id: '$odd',
        sender: BRAM,
        body: {
          t: 'state',
          eventType: 'm.room.topic',
          stateKey: '',
          content: { topic: 'Planks first' },
        },
      });
      const id = view.timeline.getByRole('button', { name: /m\.room\.topic/ });
      await id.click();
      await view.copies('$odd');
      await id.getByText('— copied').waitFor();
      await id.getByText('— copied').waitFor({ state: 'detached' });

      await page.evaluate(() => {
        navigator.clipboard.writeText = async () => {
          throw new Error('denied');
        };
        document.execCommand = () => false;
      });
      await id.click();
      await page.getByText('Could not copy the ID of the event.').waitFor({ timeout: 3000 });
      assert.equal(await id.getByText('— copied').count(), 0);

      await view.act(TIDES, 'View Source');
      await over.getByText('"event_id"').waitFor();
      await view.choose('Copy All');
      await page.getByText('Could not copy the text.').waitFor();
      assert.equal(await view.button('Copied').count(), 0);
    }
  );

  check(
    'at midnight, the messages of the day are said to be of yesterday',
    { at, now: Date.UTC(2031, 4, 14, 23, 59, 56) },
    async (view) => {
      await view.world('push', HARBOR, { id: '$late', sender: CLEO, text: 'Good night' });
      const time = rowOf(view, '$late').locator('time');
      assert.equal(await time.innerText(), '11:59 PM');
      const days = () => view.order('Today', 'Yesterday');
      assert.equal((await days()).at(-1), 'Today');
      await eventually(() => time.innerText(), 'Yesterday 11:59 PM');
      // So does the line above them, though nothing new has come.
      await eventually(async () => (await days()).at(-1), 'Yesterday');
    }
  );

  // --- Nothing is drawn anew ------------------------------------------------

  check('a row is kept, whatever is told of it or the room', { at }, async (view) => {
    await view.sees(view.message(TIDES));
    await view.world('push', HARBOR, { id: '$news', sender: BRAM, text: 'News' });
    await view.sees(view.message('News'));
    await rowOf(view, '$tides').hover();
    await view.page.waitForTimeout(200);
    await remember(view);
    const nothing = { gone: 0, fresh: [] };

    await view.world('setMembers', HARBOR, [
      { userId: ME, displayName: 'Robin Vale', powerLevel: 50, membership: 'joined' },
      { userId: ADA, displayName: 'Ada Quill', powerLevel: 100, membership: 'joined' },
      { userId: BRAM, displayName: 'Bram Tenfold', powerLevel: 0, membership: 'joined' },
    ]);
    assert.deepEqual(await redrawn(view), nothing, 'the members are told again');
    await view.world('change', HARBOR, { topic: 'Planks' });
    assert.deepEqual(await redrawn(view), nothing, 'the room is told again');
    await view.world('interrupt', HARBOR);
    assert.deepEqual(await redrawn(view), nothing, 'an update was lost');
    await view.world('resume', HARBOR);
    assert.deepEqual(await redrawn(view), nothing, 'the messages are told again');

    // What does change adds its own part, and takes nothing away.
    await view.world('patch', HARBOR, '$tides', { edited: true });
    assert.deepEqual(await redrawn(view), { gone: 0, fresh: [' (edited)'] }, 'an edit');
    await remember(view);
    await view.world('patch', HARBOR, '$tides', {
      reactions: [reacted('👍', BRAM, CLEO, ADA), reacted('🎉', ADA)],
    });
    const reaction = await redrawn(view);
    assert.equal(reaction.gone, 0, 'a reaction');
    assert.ok(reaction.fresh.every((text) => ['🎉1', '🎉', '1'].includes(text)));
    await remember(view);
    await view.world('patch', HARBOR, '$tides', {
      threadSummary: {
        count: 2,
        latest: {
          t: 'ready',
          event: {
            eventId: '$answer',
            sender: BRAM,
            ts: 0,
            body: words('Noon it is'),
            local: false,
            failed: false,
          },
        },
      },
    });
    await rowOf(view, '$tides').getByText('Noon it is').waitFor();
    assert.equal((await redrawn(view)).gone, 0, 'a thread');
  });

  check('rows that scroll by under a resting mouse are drawn once', {}, async (view) => {
    const { page } = view;
    await view.openRoom('Trail Notes');
    await view.sees(view.message('Trail note 260'));
    await view.pointAt(view.message('Trail note 260'));
    const { y, height } = await view.message('Trail note 260').boundingBox();
    const middle = y + height / 2;
    const bars = view.timeline.locator('[data-item-id] > [data-copy="skip"]');
    await eventually(() => bars.count(), 1);

    // A machine that is busy can leave a pause between two steps, and the
    // rows are still then: such a run tells nothing.
    let run = { more: 0, pause: 0, moved: 0 };
    await eventually(async () => {
      run = await page.evaluate(async () => {
        const timeline = document.querySelector('[data-testid="timeline"]');
        const drawn = () => timeline.querySelectorAll('[data-item-id] > [data-copy="skip"]').length;
        const frame = () => new Promise(requestAnimationFrame);
        let pause = 0;
        let then = performance.now();
        // The page hears of the first step a frame later: until then the row
        // that came under the mouse with it may still get a bar.
        timeline.scrollBy(0, -40);
        await frame();
        await frame();
        pause = performance.now() - then;
        then = performance.now();
        const before = drawn();
        const from = timeline.scrollTop;
        for (let step = 0; step < 24; step += 1) {
          timeline.scrollBy(0, -40);
          await frame();
          pause = Math.max(pause, performance.now() - then);
          then = performance.now();
        }
        return { more: drawn() - before, pause, moved: from - timeline.scrollTop };
      });
      if (run.pause >= 100) await page.waitForTimeout(300);
      return run.pause < 100;
    }, true);
    assert.ok(run.moved > 500, `moved by ${run.moved}`);
    assert.equal(run.more, 0, 'no row got a bar on the way');

    // The one that stays under the mouse gets its own. That can be the line of a
    // day, which has none: then it goes on to a message.
    await page.evaluate(async (y) => {
      const timeline = document.querySelector('[data-testid="timeline"]');
      const isAt = (row) => {
        const { top, bottom } = row.getBoundingClientRect();
        return top + 4 <= y && bottom - 4 >= y;
      };
      const rows = () => [...timeline.querySelectorAll('[data-item-id]')];
      for (let step = 0; step < 20 && !rows().some(isAt); step += 1) {
        timeline.scrollBy(0, -10);
        await new Promise(requestAnimationFrame);
      }
    }, middle);
    await eventually(
      () =>
        bars.evaluateAll(
          (all, y) =>
            all.some((bar) => {
              const { top, bottom } = bar.parentElement.getBoundingClientRect();
              return top <= y && bottom >= y && getComputedStyle(bar).visibility === 'visible';
            }),
          middle
        ),
      true
    );
  });

  check('a selection stays while the room goes on', { at }, async (view) => {
    const { page } = view;
    await view.sees(view.message(TIDES));
    const selection = () => page.evaluate(() => String(window.getSelection()));
    const chosen = await selectStart(view, TIDES);
    assert.ok(chosen.length > 5 && TIDES.startsWith(chosen), chosen);
    await view.world('patch', HARBOR, '$tides', { reactions: [reacted('🎉', ADA)] });
    await view.world('push', HARBOR, { id: '$news', sender: BRAM, text: 'News' });
    await view.world('setMembers', HARBOR, [
      { userId: ME, displayName: 'Robin Vale', powerLevel: 50, membership: 'joined' },
      { userId: ADA, displayName: 'Ada Q.', powerLevel: 100, membership: 'joined' },
    ]);
    await view.timeline.getByRole('button', { name: 'Ada Q.', exact: true }).first().waitFor();
    assert.equal(await selection(), chosen);
    // The browser's own menu, which copies it, is not taken over.
    await view.message(TIDES).click({ button: 'right', position: { x: 20, y: 8 } });
    await page.waitForTimeout(150);
    assert.equal(await view.button('Copy Text').count(), 0);
  });

  check(
    'a right click that selects the words under it, as on a Mac, opens the menu',
    { at },
    async (view) => {
      const { page } = view;
      await view.sees(view.message(TIDES));
      const selection = () => page.evaluate(() => String(window.getSelection()));
      // What Safari and Chrome do there between the press and the menu, but in text already selected.
      await page.evaluate(() =>
        window.addEventListener('mousedown', ({ button, target, clientX, clientY }) => {
          const chosen = window.getSelection();
          const inChosen =
            !chosen.isCollapsed &&
            Array.from(chosen.getRangeAt(0).getClientRects()).some(
              ({ left, right, top, bottom }) =>
                clientX >= left && clientX <= right && clientY >= top && clientY <= bottom
            );
          if (button === 2 && !inChosen && target instanceof Node) chosen.selectAllChildren(target);
        })
      );
      for (const text of [TIDES, PIER]) {
        await view.message(text).click({ button: 'right', position: { x: 20, y: 8 } });
        await view.button('Copy Text').waitFor();
        assert.equal(await selection(), '', 'the words are not left selected');
        await page.keyboard.press('Escape');
        await view.button('Copy Text').waitFor({ state: 'detached' });
      }
      // What the user selected keeps the menu of the browser, which copies it.
      const chosen = await selectStart(view, TIDES);
      assert.ok(chosen.length > 5, chosen);
      await view.message(TIDES).click({ button: 'right', position: { x: 20, y: 8 } });
      await page.waitForTimeout(150);
      assert.equal(await view.button('Copy Text').count(), 0);
      assert.equal(await selection(), chosen);
    }
  );

  // --- With the keyboard alone ----------------------------------------------

  check(
    'the menu key opens the menu of the row with the focus',
    { at, chromium: 'the menu key as a test presses it', notOnMac: 'menu key' },
    async (view) => {
      const { page } = view;
      await view.world('push', HARBOR, {
        id: '$joined',
        sender: CLEO,
        body: { t: 'membership', userId: CLEO, change: 'joined', content: {} },
      });
      const event = rowOf(view, '$joined');
      await event.waitFor();
      for (const key of ['ContextMenu', 'Shift+F10']) {
        await rowOf(view, '$tides').focus();
        await page.keyboard.press(key);
        await view.button('Copy Text').waitFor({ timeout: 3000 });
        await page.keyboard.press('Escape');
        await view.button('Copy Text').waitFor({ state: 'detached' });
        await eventually(() => focused(view), '$tides', 'the focus is back on the row');
      }
      await page.keyboard.press('ContextMenu');
      await page.keyboard.press('ArrowUp');
      await eventually(() => focused(view), 'Report');
      await page.keyboard.press('Enter');
      await view.over.getByText('Report Message').waitFor();
      await page.keyboard.press('Escape');
      await view.over.getByText('Report Message').waitFor({ state: 'detached' });

      await event.focus();
      await page.keyboard.press('ContextMenu');
      await view.button('Copy Link').waitFor({ timeout: 3000 });
      assert.deepEqual(await view.offered(), ['Read Receipts', 'Copy Link']);
    }
  );

  check('what a row offers is reached with Tab, and gives the focus back', { at }, async (view) => {
    const { page, over } = view;
    await view.sees(view.message(TIDES));
    for (const [item, title] of [
      ['View Reactions', 'Reacted with'],
      ['Read Receipts', 'Seen by'],
      ['Delete', 'Delete Message'],
      ['Report', 'Report Message'],
    ]) {
      await rowOf(view, '$tides').focus();
      await tabTo(view, 'Message options');
      await page.keyboard.press('Enter');
      await over.getByRole('button', { name: item, exact: true }).waitFor();
      for (let step = 0; step < 20 && (await focused(view)) !== item; step += 1) {
        await page.keyboard.press('ArrowDown');
      }
      await page.keyboard.press('Enter');
      await over.getByText(title).first().waitFor();
      await page.keyboard.press('Escape');
      await over.getByText(title).first().waitFor({ state: 'detached' });
      await eventually(() => focused(view), '$tides', `after ${item}`);
    }
    // A reaction is given and taken back with the same key.
    await tabTo(view, '👍\n2');
    await page.keyboard.press('Enter');
    const thumbs = view.timeline.getByRole('button', { name: '👍 3', exact: true, pressed: true });
    await thumbs.waitFor();
    await page.keyboard.press('Enter');
    await thumbs.waitFor({ state: 'detached' });
  });

  check('a report that is refused keeps its reason, to be sent again', { at }, async (view) => {
    const { over } = view;
    await view.act(TIDES, 'Report');
    const reason = over.getByRole('textbox', { name: 'Reason' });
    await reason.fill('This is spam');
    await view.world('refuse', 'raw.request');
    await view.choose('Report');
    await over.getByText('Couldn’t report the message. Try again.').waitFor();
    assert.equal(await reason.inputValue(), 'This is spam');
    await view.world('allow', 'raw.request');
    await view.choose('Report');
    await over.getByText('Report sent.').waitFor();
    const reports = (await view.asked('raw.request')).filter(({ method }) => method === 'POST');
    assert.deepEqual(
      reports.map(({ body }) => body.reason),
      ['This is spam', 'This is spam']
    );
  });

  // --- What rows show -------------------------------------------------------

  const wave = drawnPicture(32, 32, () => [240, 190, 40]);
  const double = { at, pictures: { wave } };
  check('a double click answers, but not from what is in the row', double, async (view) => {
    await view.world('push', HARBOR, {
      id: '$link',
      sender: ADA,
      body: words('Look at https://example.org/tides'),
    });
    const link = view.timeline.getByRole('link', { name: 'https://example.org/tides' }).first();
    await link.evaluate((element) => element.addEventListener('click', (e) => e.preventDefault()));
    await link.dblclick();
    await view.timeline.getByRole('button', { name: '👍 2' }).dblclick();
    await view.world('push', HARBOR, {
      id: '$emoji',
      sender: ADA,
      body: words('Said :wave: twice', {
        format: 'org.matrix.custom.html',
        formatted_body:
          'Said <img data-mx-emoticon src="mxc://example.org/wave" alt=":wave:"> twice',
      }),
    });
    await rowOf(view, '$emoji').locator('img[data-mxc]').last().dblclick();
    await view.page.waitForTimeout(200);
    const cancel = view.page.getByRole('button', { name: 'Cancel reply' });
    assert.equal(await cancel.count(), 0);
    await view.message(TIDES).dblclick();
    await view.ready();
    await view.page.keyboard.type('Thanks');
    await view.page.keyboard.press('Enter');
    await eventually(async () => (await view.asked('timeline.send')).at(-1)?.replyTo, '$tides');
  });

  check('a deleted message says so, and offers what is left', { at }, async (view) => {
    await view.sees(view.message(TIDES));
    await view.world('patch', HARBOR, '$tides', {
      ...redacted,
      body: { t: 'redacted', reason: 'Old' },
    });
    const row = rowOf(view, '$tides');
    await row.getByText('Old').waitFor();
    assert.equal(await view.message(TIDES).count(), 0);
    await row.focus();
    await tabTo(view, 'Message options');
    await view.page.keyboard.press('Enter');
    await view.button('Show earlier content').waitFor();
    const offered = await view.offered();
    ['Reply', 'Reply in Thread', 'Edit Message', 'Copy Text', 'Delete'].forEach((gone) =>
      assert.ok(!offered.includes(gone), gone)
    );
    // This device showed it, and still has its text.
    await view.choose('Show earlier content');
    await view.message(TIDES).waitFor();
  });

  for (const [theme, layout, messageLayout] of [
    ['light', 'modern', 0],
    ['dark', 'modern', 0],
    ['light', 'compact', 1],
    ['dark', 'compact', 1],
  ]) {
    check(
      `long names and many reactions stay in the row at every width, ${theme} and ${layout}`,
      { at, settings: { useSystemTheme: false, themeId: `${theme}-theme`, messageLayout } },
      async (view) => {
        const { page } = view;
        const long = 'Maximilian Alexander of the Outer Harbor '.repeat(12).trim();
        const unbroken = 'W'.repeat(400);
        const many = Array.from({ length: 300 }, (_, index) => reacted(`r${index}`, ADA));
        await view.world('setMembers', HARBOR, [
          { userId: ME, displayName: 'Robin Vale', powerLevel: 50, membership: 'joined' },
          { userId: ADA, displayName: long, powerLevel: 100, membership: 'joined' },
          { userId: BRAM, displayName: unbroken, powerLevel: 0, membership: 'joined' },
          {
            userId: CLEO,
            displayName: '\u202Eelc\u0301\u0301\u0301\u0301',
            powerLevel: 0,
            membership: 'joined',
          },
        ]);
        await view.world(
          'push',
          HARBOR,
          { id: '$many', sender: BRAM, text: 'Many', reactions: many },
          { id: '$odd', sender: CLEO, text: 'Odd', reactions: [reacted('x'.repeat(2000), ADA)] },
          { id: '$long', sender: ADA, text: 'M'.repeat(400), reactions: [reacted('👍', ADA)] }
        );
        await view.message('M'.repeat(400)).waitFor();
        for (const width of [320, 390, 768, 1280, 1920]) {
          await page.setViewportSize({ width, height: 800 });
          await rowOf(view, '$long').waitFor();
          await page.waitForTimeout(150);
          // On a busy machine the page is laid out for the new width only later.
          const out = () =>
            view.timeline.evaluate((timeline) => {
              const frame = timeline.getBoundingClientRect();
              return [...timeline.querySelectorAll('button, time, [data-item-id]')]
                .filter((one) => {
                  const box = one.getBoundingClientRect();
                  return (
                    box.width > 0 && (box.right > frame.right + 1 || box.left < frame.left - 1)
                  );
                })
                .filter((one) => !one.closest('[class*="MessageOptions"]'))
                .map((one) => (one.getAttribute('aria-label') ?? one.innerText).slice(0, 20));
            });
          await eventually(out, [], `at ${width}`);
          await eventually(
            () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
            true,
            `no sideways scrolling at ${width}`
          );
          assert.equal(
            await rowOf(view, '$many')
              .getByRole('button', { name: /^“r\d+”, 1$/ })
              .count(),
            300
          );
          // A reaction of 2,000 letters is cut, and leaves room for others.
          const { width: chip } = await rowOf(view, '$odd')
            .locator('[data-reaction-key]')
            .boundingBox();
          assert.ok(chip < 200, `a reaction ${chip} wide at ${width}`);
        }
      }
    );
  }
});
