// An edit left open, in the whole app on the mock backend: it is kept like a
// draft, and the message is open again with the words when its view is back.
import assert from 'node:assert/strict';
import { eventually, inMacApp, mainViewSuite } from './support/mainView.mjs';

const HARBOR = '!harbor:example.org';
const ME = '@robin:example.org';
const TRAIL = '!trail:example.org';
const PIER = 'See you at the pier';
const TIDE = 'High tide is at noon';
const at = `/home/${HARBOR}/`;
const DELETED = 'The message was deleted. Your text is now in the message box.';
const CHANGED = 'This message changed. Saving will replace the newer version with yours.';
const NO_LONGER = 'You can’t edit this message anymore. Your text is now in the message box.';

const editorOf = (view) => view.page.locator('[data-slate-editor]:not([data-editable-name])');
/** What an editor holds, without what Slate puts there itself. */
const wordsIn = (editor) =>
  editor.evaluate((box) => {
    const copy = box.cloneNode(true);
    copy.querySelectorAll('[data-slate-placeholder]').forEach((one) => one.remove());
    return Array.from(copy.querySelectorAll('[data-slate-node="element"]'), (line) =>
      line.textContent.replaceAll('\uFEFF', '')
    ).join('\n');
  });
const opened = async (view, name) => {
  await eventually(() => view.title.innerText(), name, 'the room that is open');
  await view.composer.waitFor();
};
const go = async (view, name) => {
  await view.openRoom(name);
  await opened(view, name);
};
const focused = (view) =>
  view.page.evaluate(
    () => document.activeElement?.getAttribute('data-editable-name') ?? document.activeElement?.role
  );
/** Starts to edit a message and writes behind it. */
const startEdit = async (view, text, more) => {
  await view.act(text, 'Edit Message');
  const editor = editorOf(view);
  await editor.waitFor();
  await eventually(() => wordsIn(editor), text);
  await view.page.keyboard.type(more);
  await eventually(() => wordsIn(editor), `${text}${more}`);
};
/** The message is open for editing with these words. */
const editing = async (view, words) => {
  const editor = editorOf(view);
  await editor.waitFor();
  await eventually(() => wordsIn(editor), words);
  assert.equal(await editor.count(), 1);
};
/** Goes from the empty message box into the edit that is open, by the up arrow. */
const enter = async (view) => {
  await view.composer.click();
  await view.page.keyboard.press('ArrowUp');
  await eventually(() => focused(view), 'textbox');
};
const waits = (view) => view.page.getByTestId('edit-waits');
/** The edit is not open: a line at the message box offers to go on with it. */
const waiting = async (view) => {
  await waits(view).waitFor();
  assert.equal(await editorOf(view).count(), 0);
  assert.equal(await view.page.getByText('Editing Message').count(), 0);
};
/** Makes the page as slow as a machine `times` slower than this one. */
const slowDown = async (page, times) => {
  if (page.context().browser().browserType().name() === 'chromium') {
    const session = await page.context().newCDPSession(page);
    await session.send('Emulation.setCPUThrottlingRate', { rate: times });
    return;
  }
  await page.evaluate((share) => {
    setInterval(() => {
      const until = performance.now() + 16 * share;
      while (performance.now() < until);
    }, 16);
  }, times - 1);
};
const goByAddress = async (view, roomId, name) => {
  await view.page.evaluate((hash) => {
    window.location.hash = hash;
  }, `/home/${roomId}/`);
  await opened(view, name);
};
/** On a phone, a message is edited in the message box. */
const pickOnPhone = async (view, text = PIER) => {
  const sheet = view.page.getByRole('dialog');
  await view.message(text).last().dispatchEvent('contextmenu');
  await sheet.getByRole('button', { name: 'Edit Message', exact: true }).click();
  await sheet.waitFor({ state: 'detached' });
  await view.page.getByText('Editing Message').waitFor();
};
const startPhoneEdit = async (view, more, text = PIER) => {
  await pickOnPhone(view, text);
  await eventually(() => wordsIn(view.composer), PIER);
  await view.composer.tap();
  await view.page.keyboard.press('End');
  await view.page.keyboard.insertText(more);
  await eventually(() => wordsIn(view.composer), `${PIER}${more}`);
};
/** Many messages come after those of the room, which are then further back than what is loaded. */
const writeOn = async (view) => {
  const more = Array.from({ length: 400 }, (_, index) => ({
    id: `$later-${index}`,
    sender: '@bram:example.org',
    text: `Later ${index}`,
  }));
  const before = await view.page.evaluate(
    (roomId) =>
      /** @type {any} */ (window).world
        .eventsOf(roomId)
        .map(({ id, sender, isOwn, body, ts }) => ({ id, sender, isOwn, body, ts })),
    HARBOR
  );
  await view.world('history', HARBOR, [...before, ...more], 30);
  // The app loads what is further back by itself.
  await view.world('hold', 'timeline.paginate');
};
const edits = async (view) =>
  (await view.asked('timeline.edit')).map(({ itemId, content }) => [itemId, content.body]);
const stored = (view) =>
  view.page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes('draft.edit')));

/** On a phone, a save fails after the user has come back and writes something else. */
const failedMeanwhile = async (view) => {
  const { page } = view;
  await view.world('hold', 'timeline.edit');
  await startPhoneEdit(view, ' at two');
  await view.button('Send').tap();
  await eventually(async () => (await edits(view)).length, 1);
  await goByAddress(view, TRAIL, 'Trail Notes');
  await goByAddress(view, HARBOR, 'Harbor Plans');
  await view.composer.tap();
  await page.keyboard.insertText('Dear');
  await view.world('refuse', 'timeline.edit');
  await view.world('release', 'timeline.edit');
  await page.getByText('Failed to save edit').waitFor();
  await page.keyboard.insertText(' all');
  await eventually(() => wordsIn(view.composer), 'Dear all');
};

mainViewSuite((check) => {
  check('an edit is open again when its room is', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await go(view, 'Trail Notes');
    assert.equal(await editorOf(view).count(), 0);
    assert.equal(await wordsIn(view.composer), '');
    await go(view, 'Harbor Plans');
    await editing(view, `${PIER} at two`);
    // It does not take the keys. Up in the box goes into it, behind its words.
    assert.notEqual(await focused(view), 'textbox');
    await enter(view);
    await page.keyboard.type(' or three');
    await editing(view, `${PIER} at two or three`);
    await page.keyboard.press('Enter');
    await view.sees(view.message(`${PIER} at two or three (edited)`));
    assert.deepEqual(await edits(view), [['$pier', `${PIER} at two or three`]]);
    // It is over then, and does not open once more.
    await go(view, 'Trail Notes');
    await go(view, 'Harbor Plans');
    await view.sees(view.message(`${PIER} at two or three (edited)`));
    await page.waitForTimeout(300);
    assert.equal(await editorOf(view).count(), 0);
    assert.deepEqual(await stored(view), []);
  });

  check('Escape and Cancel throw it away, and one without changes closes', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    for (const leave of [
      () => page.keyboard.press('Escape'),
      () => view.button('Cancel').click(),
    ]) {
      await startEdit(view, PIER, ' at two');
      await go(view, 'Trail Notes');
      await go(view, 'Harbor Plans');
      await editing(view, `${PIER} at two`);
      await enter(view);
      await leave();
      await editorOf(view).waitFor({ state: 'detached' });
      await go(view, 'Trail Notes');
      await go(view, 'Harbor Plans');
      await view.sees(view.message(PIER));
      await page.waitForTimeout(300);
      assert.equal(await editorOf(view).count(), 0);
    }
    await view.act(PIER, 'Edit Message');
    await editorOf(view).waitFor();
    await go(view, 'Trail Notes');
    await go(view, 'Harbor Plans');
    await view.sees(view.message(PIER));
    await page.waitForTimeout(300);
    assert.equal(await editorOf(view).count(), 0);
    assert.deepEqual(await edits(view), []);
    assert.deepEqual(await stored(view), []);
  });

  check('one that is taken to go out later is over', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await view.world('queueEdits');
    const saved = async (count) => eventually(async () => (await edits(view)).length, count);
    await startEdit(view, PIER, ' at two');
    await page.keyboard.press('Enter');
    await saved(1);
    await go(view, 'Trail Notes');
    await go(view, 'Harbor Plans');
    await view.sees(view.message(PIER));
    await page.waitForTimeout(300);
    assert.equal(await editorOf(view).count(), 0);
    assert.deepEqual(await stored(view), []);

    // What is written after that is an edit of its own.
    await startEdit(view, PIER, ' at two');
    await view.button('Formatting').first().click();
    await view.button('Block Quote').waitFor();
    await page.getByText('Save', { exact: true }).click();
    await saved(2);
    await view.button('Block Quote').click();
    await go(view, 'Trail Notes');
    await go(view, 'Harbor Plans');
    const quote = editorOf(view).locator('blockquote');
    await quote.waitFor();
    assert.equal((await quote.innerText()).trim(), `${PIER} at two`);
    assert.equal((await editorOf(view).innerText()).trim(), `${PIER} at two`);
    await enter(view);
    await page.keyboard.press('Escape');
    await editorOf(view).waitFor({ state: 'detached' });

    await startEdit(view, PIER, ' at two');
    await page.keyboard.press('Enter');
    await saved(3);
    // Asked for is not answered yet: without an answer the edit would be kept.
    await page.waitForTimeout(300);
    await page.reload();
    await opened(view, 'Harbor Plans');
    await view.sees(view.message(PIER));
    await page.waitForTimeout(300);
    assert.equal(await editorOf(view).count(), 0);
  });

  check('it is there after a reload, once', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await page.reload();
    await opened(view, 'Harbor Plans');
    await editing(view, `${PIER} at two`);
    await enter(view);
    await page.keyboard.press('Escape');
    await editorOf(view).waitFor({ state: 'detached' });
    await page.reload();
    await opened(view, 'Harbor Plans');
    await view.sees(view.message(PIER));
    await page.waitForTimeout(300);
    assert.equal(await editorOf(view).count(), 0);
    assert.deepEqual(await stored(view), []);
  });

  check(
    'an app that ends without a word to its page keeps it, also twice without a key',
    { at, before: inMacApp },
    async (view) => {
      const { page } = view;
      await opened(view, 'Harbor Plans');
      await startEdit(view, PIER, ' at two');
      await page.waitForTimeout(300);
      await page.reload();
      await opened(view, 'Harbor Plans');
      await editing(view, `${PIER} at two`);
      await page.reload();
      await opened(view, 'Harbor Plans');
      await editing(view, `${PIER} at two`);
    }
  );

  check('a thread opened from the room gives it back, and has its own', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await view.act(TIDE, 'Reply in Thread');
    await page.keyboard.type('Noted');
    await page.keyboard.press('Enter');
    await page.getByTestId('thread-header').waitFor();
    await view.message('Noted').waitFor();
    await page.waitForTimeout(300);
    assert.equal(await editorOf(view).count(), 0);
    await startEdit(view, 'Noted', ' twice');
    await go(view, 'Harbor Plans');
    await page.getByTestId('thread-header').waitFor({ state: 'detached' });
    await editing(view, `${PIER} at two`);
    await go(view, 'Trail Notes');
    await go(view, 'Harbor Plans');
    await editing(view, `${PIER} at two`);
  });

  check('a link to another message leaves the view and the focus alone', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await page.evaluate((hash) => {
      window.location.hash = hash;
    }, `/home/${HARBOR}/$tides/`);
    await view.sees(view.message(TIDE));
    await editing(view, `${PIER} at two`);
    await go(view, 'Trail Notes');
    await go(view, 'Harbor Plans');
    await editing(view, `${PIER} at two`);
  });

  check('a message further back is gone to when asked for', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await go(view, 'Trail Notes');
    await writeOn(view);
    await go(view, 'Harbor Plans');
    await waiting(view);
    await view.sees(view.message('Later 399'));
    // What is written stays in the box, also while the message is looked for.
    await page.keyboard.type('Dear');
    await view.world('holdTimelines');
    await view.button('Resume editing').click();
    await page.keyboard.type(' all');
    await view.world('releaseTimelines');
    await editing(view, `${PIER} at two`);
    await view.sees(editorOf(view));
    await waits(view).waitFor({ state: 'detached' });
    await eventually(() => wordsIn(view.composer), 'Dear all');
    await go(view, 'Trail Notes');
    await go(view, 'Harbor Plans');
    await waiting(view);
    await view.button('Resume editing').click();
    await editing(view, `${PIER} at two`);
    await eventually(() => focused(view), 'textbox');
    await page.keyboard.press('Escape');
    await editorOf(view).waitFor({ state: 'detached' });
    assert.equal(await waits(view).count(), 0);
    await view.world('release', 'timeline.paginate');
    assert.deepEqual(await stored(view), []);
  });

  const GONE = 'The original message is no longer available.';
  check('one whose message is gone from the homeserver gives its words', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await go(view, 'Trail Notes');
    await writeOn(view);
    await view.world('remove', HARBOR, '$pier');
    await go(view, 'Harbor Plans');
    await waiting(view);
    await view.button('Resume editing').click();
    await page.getByText(`${GONE} Your text is now in the message box.`, { exact: true }).waitFor();
    await eventually(() => wordsIn(view.composer), `${PIER} at two`);
    await view.sees(view.message('Later 399'));
    assert.equal(await waits(view).count(), 0);
    assert.equal(await page.getByText('The message could not be found.').count(), 0);
    assert.deepEqual(await stored(view), []);
    await view.world('release', 'timeline.paginate');
  });

  /** An edit as it is stored, without a word in it. */
  const wordless = [
    `dirac.draft.edit:"${ME}" ${JSON.stringify([HARBOR, null, 'sign-in-1'])}`,
    JSON.stringify([
      {
        eventId: '$lost',
        before: '',
        text: [{ type: 'paragraph', children: [{ text: ' ' }] }],
      },
    ]),
  ];
  check(
    'and says nothing of them where there are none',
    {
      at,
      before: ({ context }) =>
        context.addInitScript(([key, value]) => localStorage.setItem(key, value), wordless),
    },
    async (view) => {
      const { page } = view;
      await opened(view, 'Harbor Plans');
      await waiting(view);
      await view.button('Resume editing').click();
      await page.getByText(GONE, { exact: true }).waitFor();
      assert.equal(await wordsIn(view.composer), '');
      assert.equal(await waits(view).count(), 0);
    }
  );

  check('asked for where its message is, it takes the keys at once', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await view.world('push', HARBOR, { id: '$ropes', sender: ME, text: 'Bring the ropes' });
    await startEdit(view, PIER, ' at two');
    // Another edit is begun and ended: the one left open waits.
    await view.act('Bring the ropes', 'Edit Message');
    await eventually(() => wordsIn(editorOf(view)), 'Bring the ropes');
    await page.keyboard.press('Escape');
    await waiting(view);
    await view.composer.click();
    await page.keyboard.type('Dear all');
    await view.button('Resume editing').click();
    await page.keyboard.type(' sharp');
    await editing(view, `${PIER} at two sharp`);
    assert.equal(await wordsIn(view.composer), 'Dear all');
  });

  check('a message changed meanwhile is told of', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await go(view, 'Trail Notes');
    await view.world('patch', HARBOR, '$pier', {
      body: {
        t: 'message',
        eventType: 'm.room.message',
        content: { msgtype: 'm.text', body: 'See you at the lighthouse' },
      },
      edited: true,
    });
    await go(view, 'Harbor Plans');
    await editing(view, `${PIER} at two`);
    await page.getByText(CHANGED).waitFor();
    // Told once: the edit is of the message as it is now.
    await go(view, 'Trail Notes');
    await page.getByText(CHANGED).waitFor({ state: 'detached' });
    // Its time in its own room goes by.
    await page.waitForTimeout(4200);
    await go(view, 'Harbor Plans');
    await editing(view, `${PIER} at two`);
    await page.waitForTimeout(300);
    assert.equal(await page.getByText(CHANGED).count(), 0);
  });

  /** The message is edited on another device of the user's. */
  const changeElsewhere = (view, text, more = {}) =>
    view.world('patch', HARBOR, '$pier', {
      body: {
        t: 'message',
        eventType: 'm.room.message',
        content: { msgtype: 'm.text', body: text, ...more },
      },
      edited: true,
    });
  const told = (view) => view.page.getByText(CHANGED);

  check('a message changed while its edit is open is told of at once', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    // Nothing of its words changed: nothing is told.
    await view.world('patch', HARBOR, '$pier', {
      reactions: [{ key: '🌊', senders: [{ userId: '@ada:example.org', ts: 1 }] }],
    });
    await page.waitForTimeout(300);
    assert.equal(await told(view).count(), 0);

    await changeElsewhere(view, 'See you at the lighthouse');
    await told(view).waitFor();
    assert.equal(await told(view).count(), 1);
    // The words and the caret stay, and nothing was sent.
    await page.keyboard.type(' sharp');
    await editing(view, `${PIER} at two sharp`);
    assert.deepEqual(await edits(view), []);

    // Each change is told of once, also over a visit elsewhere.
    await told(view).waitFor({ state: 'detached' });
    await go(view, 'Trail Notes');
    await go(view, 'Harbor Plans');
    await editing(view, `${PIER} at two sharp`);
    await page.waitForTimeout(300);
    assert.equal(await told(view).count(), 0);
    await changeElsewhere(view, 'See you at the ferry');
    await told(view).waitFor();

    // Saving replaces it, and one's own edit is no news.
    await told(view).waitFor({ state: 'detached' });
    await enter(view);
    await page.keyboard.press('Enter');
    await view.sees(view.message(`${PIER} at two sharp (edited)`));
    await editorOf(view).waitFor({ state: 'detached' });
    await page.waitForTimeout(300);
    assert.equal(await told(view).count(), 0);
    assert.deepEqual(await edits(view), [['$pier', `${PIER} at two sharp`]]);
  });

  check('and before a save that was asked for already', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    // Whom it answers is looked up before it is saved.
    const mentions = { 'm.mentions': { user_ids: ['@ada:example.org'] } };
    await view.world('patch', HARBOR, '$pier', {
      inReplyTo: { eventId: '$tides', event: { t: 'unavailable' } },
    });
    await changeElsewhere(view, PIER, mentions);
    await view.world('hold', 'event.raw');
    await view.act(`${PIER} (edited)`, 'Edit Message');
    await eventually(() => wordsIn(editorOf(view)), PIER);
    await page.keyboard.type(' at two');
    await page.keyboard.press('Enter');
    await eventually(async () => (await view.asked('event.raw')).length, 1);
    await changeElsewhere(view, 'See you at the lighthouse', mentions);
    await told(view).waitFor();
    // One can write on at once, though the answer is still to come.
    await editorOf(view).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' sharp');
    await editing(view, `${PIER} at two sharp`);
    await view.world('release', 'event.raw');
    await page.waitForTimeout(400);
    assert.deepEqual(await edits(view), []);
    await editing(view, `${PIER} at two sharp`);
    assert.equal(await page.getByText('Failed to save edit').count(), 0);
    // Pressed again, knowing of it, it is saved.
    await editorOf(view).click();
    await page.keyboard.press('Enter');
    await eventually(() => edits(view), [['$pier', `${PIER} at two sharp`]]);
  });

  check('and where the box was emptied to write it anew', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    await eventually(() => wordsIn(editorOf(view)), '');
    await changeElsewhere(view, 'See you at the lighthouse');
    await told(view).waitFor();
    await page.keyboard.type('Meet me at two');
    await editing(view, 'Meet me at two');
  });

  check('on a phone it is told of in the same words', { at, phone: true }, async (view) => {
    await opened(view, 'Harbor Plans');
    await startPhoneEdit(view, ' at two');
    await changeElsewhere(view, 'See you at the lighthouse');
    await told(view).waitFor();
    await eventually(() => wordsIn(view.composer), `${PIER} at two`);
    await told(view).waitFor({ state: 'detached' });
    await view.button('Send').tap();
    await view.page.getByText('Editing Message').waitFor({ state: 'detached' });
    await view.page.waitForTimeout(300);
    assert.equal(await told(view).count(), 0);
    assert.deepEqual(await edits(view), [['$pier', `${PIER} at two`]]);
  });

  /** On a phone, a save that waits for the message it answers (`event.raw`). */
  const heldSave = async (view) => {
    await opened(view, 'Harbor Plans');
    await view.world('patch', HARBOR, '$pier', {
      inReplyTo: { eventId: '$tides', event: { t: 'unavailable' } },
    });
    await changeElsewhere(view, PIER, { 'm.mentions': { user_ids: ['@ada:example.org'] } });
    await view.world('hold', 'event.raw');
    await startPhoneEdit(view, ' at two', `${PIER} (edited)`);
  };
  const saves = (view) =>
    eventually(async () => (await view.asked('event.raw')).length, 1, 'the save is under way');

  check('nothing shows of what is typed while it is saved', { at, phone: true }, async (view) => {
    const { page } = view;
    await heldSave(view);
    await view.button('Send').tap();
    await saves(view);
    await page.keyboard.type('xyz');
    await page.waitForTimeout(200);
    assert.equal(await wordsIn(view.composer), `${PIER} at two`);
    await view.world('release', 'event.raw');
    await page.getByText('Editing Message').waitFor({ state: 'detached' });
    assert.deepEqual(await edits(view), [['$pier', `${PIER} at two`]]);
    await eventually(() => wordsIn(view.composer), '');
  });

  for (const [from, press] of /** @type {[string, (view: any) => Promise<void>][]} */ ([
    ['the text', (view) => view.page.keyboard.press('Enter')],
    [
      'Send',
      async (view) => {
        await view.button('Send').focus();
        await view.page.keyboard.press('Enter');
      },
    ],
  ])) {
    check(`Escape calls a save off from ${from}`, { at, phone: true }, async (view) => {
      const { page } = view;
      await heldSave(view);
      await press(view);
      await saves(view);
      await page.keyboard.press('Escape');
      await page.getByText('Editing Message').waitFor({ state: 'detached' });
      await eventually(() => focused(view), 'RoomInput');
      await view.world('release', 'event.raw');
      await page.keyboard.type('On');
      await page.waitForTimeout(300);
      assert.deepEqual(await edits(view), []);
      await eventually(() => wordsIn(view.composer), 'On');
    });
  }

  check('a sticker sent meanwhile leaves the view alone', { at, phone: true }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await view.world('setAccountData', 'im.ponies.user_emotes', {
      pack: { display_name: 'Mine', usage: ['sticker'] },
      images: { gull: { url: 'mxc://example.org/gull', body: 'A gull', info: { w: 64, h: 64 } } },
    });
    const more = Array.from({ length: 40 }, (_, index) => ({
      id: `$later-${index}`,
      sender: '@bram:example.org',
      text: `Later ${index}`,
    }));
    const events = await page.evaluate(
      (roomId) =>
        /** @type {any} */ (window).world
          .eventsOf(roomId)
          .map(({ id, sender, isOwn, body, ts }) => ({ id, sender, isOwn, body, ts })),
      HARBOR
    );
    await view.world('history', HARBOR, [...events, ...more]);
    await view.sees(view.message('Later 39'));
    const mine = 'I can order the planks';
    const scrolled = () => view.timeline.evaluate((timeline) => timeline.scrollTop);
    // As a finger does it: on to the top, also when older messages come in above.
    const goUp = async () => {
      await view.timeline.evaluate((timeline) => {
        timeline.scrollTop = 0;
      });
      return view.inSight(view.message(mine));
    };
    await eventually(goUp, true, 'the message further up');
    await pickOnPhone(view, mine);
    const box = page.locator('[data-room-composer]');
    await box.getByLabel('Emoji', { exact: true }).tap();
    await box.getByPlaceholder('Search').waitFor();
    await box.getByRole('button', { name: 'Sticker', exact: true }).tap();
    const gull = box.getByRole('button', { name: /gull/i }).first();
    await gull.waitFor();
    await page.waitForTimeout(300);
    const before = await scrolled();
    await gull.tap();
    await eventually(async () => (await view.asked('timeline.send')).length, 1);
    await page.waitForTimeout(500);
    assert.ok(Math.abs((await scrolled()) - before) < 5, 'the view stays');
  });

  const deleted = { body: { t: 'redacted' }, editable: false, canReply: false, reactions: [] };
  check('the words of a deleted message go into the message box', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await go(view, 'Trail Notes');
    await view.world('patch', HARBOR, '$pier', deleted);
    await go(view, 'Harbor Plans');
    await page.getByText(DELETED).waitFor();
    await eventually(() => wordsIn(view.composer), `${PIER} at two`);
    assert.equal(await editorOf(view).count(), 0);
    assert.deepEqual(await stored(view), []);
  });

  check('also while it is on screen, below what the box holds', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await view.composer.click();
    await page.keyboard.type('Dear all');
    await startEdit(view, PIER, ' at two');
    await view.world('patch', HARBOR, '$pier', deleted);
    await page.getByText(DELETED).waitFor();
    await eventually(() => wordsIn(view.composer), `Dear all\n${PIER} at two`);
    assert.equal(await page.getByText(DELETED).count(), 1);
  });

  check('without words there is nothing to say of them', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, '');
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await eventually(() => wordsIn(editorOf(view)), '');
    await view.world('patch', HARBOR, '$pier', deleted);
    await page.getByText('The message was deleted.', { exact: true }).waitFor();
    assert.equal(await wordsIn(view.composer), '');
    assert.deepEqual(await stored(view), []);
  });

  check('without a message box the words wait in the draft', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await go(view, 'Trail Notes');
    await view.world('patch', HARBOR, '$pier', deleted);
    const level = (needed) =>
      view.world(
        'change',
        HARBOR,
        {},
        { ownPowerLevel: 0, powerLevels: { users: {}, users_default: 0, events_default: needed } }
      );
    await level(50);
    await view.openRoom('Harbor Plans');
    await page.getByText('You do not have permission to post in this room').waitFor();
    // Said there, and not in the room opened next.
    const said = page.getByText('The message was deleted. Your text is in your draft.');
    await view.sees(said);
    await go(view, 'Trail Notes');
    assert.equal(await said.count(), 0);
    await view.openRoom('Harbor Plans');
    await page.getByText('You do not have permission to post in this room').waitFor();
    await eventually(() => stored(view), []);
    assert.equal(await view.composer.count(), 0);
    await level(0);
    await view.composer.waitFor();
    await eventually(() => wordsIn(view.composer), `${PIER} at two`);
  });

  check('one that can no longer be edited gives its words as well', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await go(view, 'Trail Notes');
    await view.world('patch', HARBOR, '$pier', { editable: false });
    await go(view, 'Harbor Plans');
    await page.getByText(NO_LONGER).waitFor();
    await eventually(() => wordsIn(view.composer), `${PIER} at two`);
  });

  for (const [app, before] of [
    ['', undefined],
    [', in the Mac app', inMacApp],
  ]) {
    check(
      `a save that fails after the room was left keeps the words${app}`,
      { at, before },
      async (view) => {
        const { page } = view;
        await opened(view, 'Harbor Plans');
        await view.world('hold', 'timeline.edit');
        await startEdit(view, PIER, ' at two');
        await page.keyboard.press('Enter');
        await eventually(async () => (await edits(view)).length, 1);
        await go(view, 'Trail Notes');
        assert.deepEqual(await stored(view), []);
        await view.world('refuse', 'timeline.edit');
        await view.world('release', 'timeline.edit');
        // It is told in its room, and not in the one that is open.
        await page.waitForTimeout(500);
        assert.equal(await page.getByText('Failed to save edit').count(), 0);
        await go(view, 'Harbor Plans');
        await page.getByText('Failed to save edit').waitFor();
        await editing(view, `${PIER} at two`);
      }
    );

    check(
      `a save that succeeds after the room was left leaves nothing${app}`,
      { at, before },
      async (view) => {
        const { page } = view;
        await opened(view, 'Harbor Plans');
        await view.world('hold', 'timeline.edit');
        await startEdit(view, PIER, ' at two');
        await page.waitForTimeout(300);
        await page.keyboard.press('Enter');
        await eventually(async () => (await edits(view)).length, 1);
        await go(view, 'Trail Notes');
        assert.deepEqual(await stored(view), []);
        await go(view, 'Harbor Plans');
        await page.waitForTimeout(300);
        assert.equal(await editorOf(view).count(), 0);
        assert.equal(await waits(view).count(), 0);
        await view.world('release', 'timeline.edit');
        await page.waitForTimeout(300);
        assert.equal(await editorOf(view).count(), 0);
        assert.deepEqual(await stored(view), []);
      }
    );
  }

  check('letters typed on the way back stay in the message box', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await go(view, 'Trail Notes');
    await view.row('Harbor Plans').click();
    await page.keyboard.type('Dear all');
    await opened(view, 'Harbor Plans');
    await editing(view, `${PIER} at two`);
    await eventually(() => wordsIn(view.composer), 'Dear all');
    await page.keyboard.type(', hello');
    await eventually(() => wordsIn(view.composer), 'Dear all, hello');
    await editing(view, `${PIER} at two`);
  });

  check('and so do those typed once the edit is open', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await go(view, 'Trail Notes');
    await view.row('Harbor Plans').click();
    await opened(view, 'Harbor Plans');
    await editing(view, `${PIER} at two`);
    await page.keyboard.type('Dear all');
    await eventually(() => wordsIn(view.composer), 'Dear all');
    await page.keyboard.press('Enter');
    await eventually(
      async () => (await view.asked('timeline.send')).map(({ content }) => content.body),
      ['Dear all']
    );
    await editing(view, `${PIER} at two`);
    assert.deepEqual(await edits(view), []);
  });

  for (const phone of [false, true]) {
    for (const times of [1, 4, 6]) {
      const where = `${phone ? 'a phone with a keyboard' : 'a computer'}, ${times} times slower`;
      check(`no letter changes its place, on ${where}`, { at, phone }, async (view) => {
        const { page } = view;
        const isEdited = page.getByText('Editing Message');
        await opened(view, 'Harbor Plans');
        if (phone) await startPhoneEdit(view, ' at two');
        else await startEdit(view, PIER, ' at two');
        await slowDown(page, times);
        for (const words of ['Dear all, see you there', 'So long and thanks', 'Bring the ropes']) {
          await goByAddress(view, TRAIL, 'Trail Notes');
          if (phone) {
            await page.evaluate((hash) => {
              window.location.hash = hash;
            }, at);
          } else await view.row('Harbor Plans').click();
          await page.keyboard.type(words);
          await opened(view, 'Harbor Plans');
          await eventually(() => wordsIn(view.composer), words);
          assert.equal(await isEdited.count(), 0);
          // A phone's box does not take the focus with letters typed before it was there.
          if (phone) await view.composer.tap();
          await eventually(() => focused(view), 'RoomInput');
          await page.keyboard.press('Enter');
          await eventually(
            async () => (await view.asked('timeline.send')).at(-1)?.content.body,
            words
          );
          assert.deepEqual(await edits(view), []);
          await eventually(
            async () => (await editorOf(view).count()) + (await waits(view).count()),
            1
          );
        }
        // On a phone the line is always there then: the box was written in.
        if (await waits(view).count()) await view.button('Resume editing').click();
        if (phone) {
          await isEdited.waitFor();
          await eventually(() => wordsIn(view.composer), `${PIER} at two`);
        } else await editing(view, `${PIER} at two`);
      });
    }
  }

  for (const [name, txnId] of [
    ['keeps', 'txn-1'],
    ['has lost', undefined],
  ]) {
    check(`one of a message that was on its way and ${name} its name`, { at }, async (view) => {
      const { page } = view;
      await opened(view, 'Harbor Plans');
      await page.evaluate(
        ([roomId, sender]) =>
          /** @type {any} */ (window).world.push(roomId, {
            id: 'mine',
            txnId: 'txn-1',
            eventId: undefined,
            sender,
            text: 'On its way',
            sendState: { t: 'pending', since: Date.now() },
          }),
        [HARBOR, ME]
      );
      await page.evaluate(
        (roomId) => /** @type {any} */ (window).world.patch(roomId, 'mine', { eventId: undefined }),
        HARBOR
      );
      await startEdit(view, 'On its way', ' at last');
      await go(view, 'Trail Notes');
      await page.evaluate(
        ([roomId, kept]) =>
          /** @type {any} */ (window).world.patch(roomId, 'mine', {
            eventId: '$mine',
            txnId: kept ?? undefined,
            sendState: undefined,
          }),
        [HARBOR, txnId]
      );
      await go(view, 'Harbor Plans');
      await editing(view, 'On its way at last');
      await enter(view);
      await page.keyboard.press('Escape');
      await editorOf(view).waitFor({ state: 'detached' });
      await page.waitForTimeout(300);
      assert.equal(await editorOf(view).count(), 0);
      assert.deepEqual(await stored(view), []);
    });
  }

  check('on a phone it is open again in the message box', { at, phone: true }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await view.composer.tap();
    await page.keyboard.insertText('Dear all');
    await startPhoneEdit(view, ' at two');
    for (const leave of [
      () => page.reload(),
      async () => {
        await goByAddress(view, TRAIL, 'Trail Notes');
        assert.equal(await wordsIn(view.composer), '');
        await goByAddress(view, HARBOR, 'Harbor Plans');
      },
    ]) {
      await leave();
      await opened(view, 'Harbor Plans');
      await page.getByText('Editing Message').waitFor();
      await eventually(() => wordsIn(view.composer), `${PIER} at two`);
    }
    await view.button('Cancel editing').tap();
    await eventually(() => wordsIn(view.composer), 'Dear all');
    assert.deepEqual(await stored(view), []);
  });

  check(
    'on a phone it never opens under a message being written',
    { at, phone: true },
    async (view) => {
      const { page } = view;
      const isEdited = page.getByText('Editing Message');
      await opened(view, 'Harbor Plans');
      await failedMeanwhile(view);
      await waiting(view);
      // Nor when the keyboard is put away with the words still there.
      await page.evaluate(() => /** @type {HTMLElement} */ (document.activeElement).blur());
      await page.waitForTimeout(300);
      assert.equal(await isEdited.count(), 0);
      assert.equal(await wordsIn(view.composer), 'Dear all');
      await view.composer.tap();
      await view.button('Send').tap();
      await eventually(
        async () => (await view.asked('timeline.send')).map(({ content }) => content.body),
        ['Dear all']
      );
      // Nor in the empty box, in use or left: a press on the line opens it.
      await page.evaluate(() => /** @type {HTMLElement} */ (document.activeElement).blur());
      await page.waitForTimeout(300);
      await waiting(view);
      await view.button('Resume editing').tap();
      await isEdited.waitFor();
      assert.equal(await waits(view).count(), 0);
      await eventually(() => wordsIn(view.composer), `${PIER} at two`);
      assert.equal((await edits(view)).length, 1);
    }
  );

  check('a press on its message opens it on a phone at once', { at, phone: true }, async (view) => {
    await opened(view, 'Harbor Plans');
    await failedMeanwhile(view);
    await pickOnPhone(view);
    await eventually(() => wordsIn(view.composer), `${PIER} at two`);
    await view.button('Cancel editing').tap();
    await eventually(() => wordsIn(view.composer), 'Dear all');
    assert.deepEqual(await stored(view), []);
  });

  // --- Two accounts in the same room ---------------------------------------

  const WREN = '@wren:example.org';
  const shared = { at, start: { secondAccount: true } };
  /** Goes to an account by its picture in the rail, and to Harbor Plans there. */
  const toAccount = async (view, name, account) => {
    await view.page
      .getByTestId('account-home')
      .and(view.page.getByLabel(`${name}: Home`))
      .click();
    await eventually(
      () => view.page.evaluate(() => document.documentElement.dataset.account),
      account
    );
    await go(view, 'Harbor Plans');
  };
  const toWren = (view) => toAccount(view, 'Wren Vale', WREN);
  const toRobin = (view) => toAccount(view, 'Robin Vale', ME);
  /** Who saved which words. */
  const savedBy = async (view) => {
    const calls = await view.page.evaluate(() => /** @type {any} */ (window).mockBackend.calls());
    return calls
      .filter(({ method }) => method === 'timeline.edit')
      .map(({ account, params }) => [account, params.itemId, params.content.body]);
  };
  /** Nothing of an edit shows: no box, no line that offers one, no words. */
  const nothingOf = async (view, words) => {
    // One that was kept opens a moment after its room.
    await view.page.waitForTimeout(500);
    assert.equal(await editorOf(view).count(), 0);
    assert.equal(await waits(view).count(), 0);
    assert.equal(await wordsIn(view.composer), '');
    assert.equal(await view.page.getByText(words).count(), 0);
  };

  check('an edit left open stays with the account that began it', shared, async (view) => {
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await toWren(view);
    await nothingOf(view, 'at two');
    // The other one edits the same message.
    await startEdit(view, PIER, ' at nine');
    await toRobin(view);
    await editing(view, `${PIER} at two`);
    assert.deepEqual(await savedBy(view), []);
    await enter(view);
    await view.page.keyboard.press('Enter');
    await eventually(() => savedBy(view), [[ME, '$pier', `${PIER} at two`]]);
    await editorOf(view).waitFor({ state: 'detached' });
    await toWren(view);
    await editing(view, `${PIER} at nine`);
    await enter(view);
    await view.page.keyboard.press('Enter');
    await eventually(
      () => savedBy(view),
      [
        [ME, '$pier', `${PIER} at two`],
        [WREN, '$pier', `${PIER} at nine`],
      ]
    );
  });

  check('and after a reload with the other account open', shared, async (view) => {
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await toWren(view);
    await view.page.reload();
    await opened(view, 'Harbor Plans');
    await nothingOf(view, 'at two');
    await toRobin(view);
    await editing(view, `${PIER} at two`);
    assert.deepEqual(await savedBy(view), []);
  });

  check('one saved as the account is left goes out for it, once', shared, async (view) => {
    await opened(view, 'Harbor Plans');
    await view.world('hold', 'timeline.edit');
    await startEdit(view, PIER, ' at two');
    await view.page.keyboard.press('Enter');
    await eventually(() => savedBy(view), [[ME, '$pier', `${PIER} at two`]]);
    await toWren(view);
    await view.world('release', 'timeline.edit');
    await view.page.waitForTimeout(500);
    assert.equal(await editorOf(view).count(), 0);
    assert.equal(await waits(view).count(), 0);
    await toRobin(view);
    // "(edited)" stands behind the words.
    await view.timeline.getByText(`${PIER} at two`).waitFor();
    assert.equal(await editorOf(view).count(), 0);
    assert.equal((await savedBy(view)).length, 1);
  });

  check('one that fails then waits with the account that began it', shared, async (view) => {
    await opened(view, 'Harbor Plans');
    await view.world('hold', 'timeline.edit');
    await view.world('refuse', 'timeline.edit');
    await startEdit(view, PIER, ' at two');
    await view.page.keyboard.press('Enter');
    await eventually(async () => (await savedBy(view)).length, 1);
    await toWren(view);
    await view.world('release', 'timeline.edit');
    await nothingOf(view, 'at two');
    await toRobin(view);
    await editing(view, `${PIER} at two`);
    assert.equal((await savedBy(view)).length, 1);
  });

  check(
    'on a phone too it stays with the account that began it',
    { ...shared, phone: true },
    async (view) => {
      const { page } = view;
      await opened(view, 'Harbor Plans');
      await startPhoneEdit(view, ' at two');
      const change = async (name, account) => {
        await page.evaluate((hash) => {
          window.location.hash = hash;
        }, '/home/');
        await toAccount(view, name, account);
      };
      await change('Wren Vale', WREN);
      await nothingOf(view, 'at two');
      assert.equal(await page.getByText('Editing Message').count(), 0);
      await change('Robin Vale', ME);
      await page.getByText('Editing Message').waitFor();
      await eventually(() => wordsIn(view.composer), `${PIER} at two`);
      await view.composer.tap();
      await view.button('Send').tap();
      await eventually(() => savedBy(view), [[ME, '$pier', `${PIER} at two`]]);
    }
  );
});
