// An edit left open, in the whole app on the mock backend: it is kept like a
// draft, and the message is open again with the words when its view is back.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const HARBOR = '!harbor:example.org';
const PIER = 'See you at the pier';
const TIDE = 'High tide is at noon';
const at = `/home/${HARBOR}/`;
const DELETED = 'The message was deleted while you were editing it.';
const CHANGED = 'The message was changed while you were editing it.';
const NO_LONGER = 'The message you were editing can no longer be edited.';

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
const edits = async (view) =>
  (await view.asked('timeline.edit')).map(({ itemId, content }) => [itemId, content.body]);
const stored = (view) =>
  view.page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes('draft.edit')));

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
    // The caret is behind the words, and what is typed goes on there.
    await eventually(() => focused(view), 'textbox');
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
      await eventually(() => focused(view), 'textbox');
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

  check('it is there after a reload, once', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await page.reload();
    await opened(view, 'Harbor Plans');
    await editing(view, `${PIER} at two`);
    await page.keyboard.press('Escape');
    await editorOf(view).waitFor({ state: 'detached' });
    await page.reload();
    await opened(view, 'Harbor Plans');
    await view.sees(view.message(PIER));
    await page.waitForTimeout(300);
    assert.equal(await editorOf(view).count(), 0);
    assert.deepEqual(await stored(view), []);
  });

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

  check('a message further back is gone to', { at }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await startEdit(view, PIER, ' at two');
    await go(view, 'Trail Notes');
    const more = Array.from({ length: 80 }, (_, index) => ({
      id: `$later-${index}`,
      sender: '@bram:example.org',
      text: `Later ${index}`,
    }));
    const before = await page.evaluate(
      (roomId) =>
        /** @type {any} */ (window).world
          .eventsOf(roomId)
          .map(({ id, sender, isOwn, body, ts }) => ({ id, sender, isOwn, body, ts })),
      HARBOR
    );
    await view.world('history', HARBOR, [...before, ...more], 30);
    await go(view, 'Harbor Plans');
    await editing(view, `${PIER} at two`);
    await view.sees(editorOf(view));
    await page.keyboard.press('Escape');
    await editorOf(view).waitFor({ state: 'detached' });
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
    await go(view, 'Harbor Plans');
    await editing(view, `${PIER} at two`);
    await page.waitForTimeout(300);
    assert.equal(await page.getByText(CHANGED).count(), 0);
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

  check('a save that fails after the room was left keeps the words', { at }, async (view) => {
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
    await page.getByText('Failed to save edit').waitFor();
    await go(view, 'Harbor Plans');
    await editing(view, `${PIER} at two`);
  });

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

  check('on a phone it is open again in the message box', { at, phone: true }, async (view) => {
    const { page } = view;
    await opened(view, 'Harbor Plans');
    await view.composer.tap();
    await page.keyboard.insertText('Dear all');
    const sheet = page.getByRole('dialog');
    await view.message(PIER).last().dispatchEvent('contextmenu');
    await sheet.getByRole('button', { name: 'Edit Message', exact: true }).click();
    await sheet.waitFor({ state: 'detached' });
    await page.getByText('Editing Message').waitFor();
    await eventually(() => wordsIn(view.composer), PIER);
    await view.composer.tap();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' at two');
    await eventually(() => wordsIn(view.composer), `${PIER} at two`);
    for (const leave of [
      () => page.reload(),
      async () => {
        await page.evaluate((hash) => {
          window.location.hash = hash;
        }, '/home/!trail:example.org/');
        await opened(view, 'Trail Notes');
        assert.equal(await wordsIn(view.composer), '');
        await page.evaluate((hash) => {
          window.location.hash = hash;
        }, at);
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
});
