import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.EDITOR_TEST_BROWSER ?? 'msedge');
const base = process.env.EDITOR_TEST_URL ?? 'http://127.0.0.1:8082';
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  /** What one document left behind: no page error, nothing the mock did not answer. */
  const clean = async (where) => {
    assert.deepEqual(errors, [], where);
    assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), [], where);
  };
  const committed = () => page.evaluate(() => window.messageEditTests.committed());

  // Opening an edit while the room composer is mounted and empty. Editors used
  // to share one empty-paragraph object, so each claimed it from the other and
  // Slate's findPath threw, crashing the client.
  await page.goto(`${base}/tests/message-edit.html?composer`);
  const composer = page.locator('[data-editable-name="RoomInput"]');
  const inlineEditor = page.locator('[data-slate-editor]:not([data-editable-name])');
  await composer.waitFor();
  await page.evaluate(() => window.messageEditTests.open());
  await inlineEditor.waitFor();
  assert.equal(await inlineEditor.innerText(), 'Original message');
  await composer.click();
  await page.keyboard.type('Composer draft');
  await inlineEditor.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' again');
  await page.getByText('Cancel', { exact: true }).click();
  await inlineEditor.waitFor({ state: 'detached' });
  await page.evaluate(() => window.messageEditTests.open());
  await inlineEditor.waitFor();
  assert.equal(await inlineEditor.innerText(), 'Original message');
  assert.equal(await composer.innerText(), 'Composer draft');
  await clean('beside the composer');

  // Saving a message whose send is still pending edits it at once: the
  // backend edits the queued send, so the UI does not wait for the echo.
  await page.goto(`${base}/tests/message-edit.html`);
  const editor = page.locator('[data-slate-editor]');
  await editor.fill('Revised message');
  await page.getByText('Save', { exact: true }).click();
  await page.waitForFunction(() => window.messageEditTests.snapshot().sends.length === 1);
  assert.equal(await editor.getAttribute('contenteditable'), 'false');
  // The echo becoming the remote event while the save runs does not reseed
  // the editor or stop the save, once the remote item has reached it.
  assert.equal((await committed()).eventId, null);
  await page.evaluate(() => window.messageEditTests.acknowledge());
  await page.waitForFunction(() => window.messageEditTests.committed().eventId === '$original');
  assert.equal(await editor.getAttribute('contenteditable'), 'false');
  assert.equal(await editor.innerText(), 'Revised message');
  await page.evaluate(() => window.messageEditTests.fail());
  await page.getByText('Failed to save edit', { exact: true }).waitFor();
  assert.equal(await editor.getAttribute('contenteditable'), 'true');
  assert.equal(await editor.innerText(), 'Revised message');

  // A replacement item object for the same message must not reseed Slate.
  const before = (await committed()).objects;
  await page.evaluate(() => window.messageEditTests.rerender());
  await page.waitForFunction(
    (objects) => window.messageEditTests.committed().objects === objects + 1,
    before
  );
  assert.equal(await editor.innerText(), 'Revised message');
  await page.getByText('Save', { exact: true }).click();
  await page.waitForFunction(() => window.messageEditTests.snapshot().sends.length === 2);
  const { sends, sentWith } = await page.evaluate(() => window.messageEditTests.snapshot());
  // The first save went out with the local echo, the retry with the remote item.
  assert.deepEqual(sentWith, [null, '$original']);
  for (const edit of sends) {
    assert.equal(edit.roomId, '!edits:example.org');
    assert.deepEqual(edit.focus, { t: 'live' });
    assert.equal(edit.showHidden, true);
    assert.equal(edit.itemId, 'item-1');
    assert.equal(edit.content.body, 'Revised message');
    assert.equal(edit.content.msgtype, 'm.text');
    // The backend adds the relation; the content is the new content only.
    assert.equal(edit.content['m.relates_to'], undefined);
    assert.equal(edit.content['m.new_content'], undefined);
  }
  await page.evaluate(() => window.messageEditTests.succeed());
  await editor.waitFor({ state: 'detached' });

  await clean('saving and retrying');

  // Cancel remains available while a save is still looking up the reply.
  await page.goto(`${base}/tests/message-edit.html?unloaded-reply`);
  const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
  await editor.fill('Canceled edit');
  await page.getByText('Save', { exact: true }).click();
  await page.waitForFunction(() => window.messageEditTests.lookups() === 1);
  await cancel.click();
  await editor.waitFor({ state: 'detached' });
  const answered = await page.evaluate(() => window.mockBackend.answered());
  await page.evaluate(() => window.messageEditTests.releaseLookup());
  await page.waitForFunction((count) => window.mockBackend.answered() > count, answered);
  const beforeHandoff = await page.evaluate(() => window.messageEditTests.snapshot());
  assert.deepEqual(beforeHandoff.sends, []);
  assert.deepEqual(beforeHandoff.cancels, []);
  await clean('canceling before handoff');

  // An edit already handed over can still be stopped while it waits on a local echo.
  await page.goto(`${base}/tests/message-edit.html`);
  await editor.fill('Canceled pending echo edit');
  await page.getByText('Save', { exact: true }).click();
  await page.waitForFunction(() => window.messageEditTests.snapshot().sends.length === 1);
  await cancel.click();
  await editor.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.messageEditTests.snapshot().cancels.length === 1);
  const canceled = await page.evaluate(() => window.messageEditTests.snapshot());
  assert.equal(typeof canceled.sends[0].editId, 'string');
  assert.deepEqual(canceled.cancels, [{ editId: canceled.sends[0].editId }]);
  await page.evaluate(() => window.messageEditTests.stop());
  await clean('canceling a pending echo edit');

  // Once an edit of a server event is handed over, it stays open until the answer.
  await page.goto(`${base}/tests/message-edit.html?sent`);
  await editor.fill('Edit in flight');
  await page.getByText('Save', { exact: true }).click();
  await page.waitForFunction(() => window.messageEditTests.snapshot().sends.length === 1);
  assert.ok(await cancel.isDisabled());
  await editor.click();
  await page.keyboard.press('Escape');
  assert.ok(await editor.isVisible());
  await page.evaluate(() => window.messageEditTests.fail());
  await page.getByText('Failed to save edit', { exact: true }).waitFor();
  assert.equal(await editor.innerText(), 'Edit in flight');
  await cancel.click();
  await editor.waitFor({ state: 'detached' });
  await clean('canceling after a refusal');

  // Toolbar actions mutate Slate directly, even when Editable is read-only.
  await page.reload();
  await editor.fill('Keep my later formatting');
  // These icon buttons have no accessible labels. Verify the quote tooltip
  // before using its position so a toolbar layout change cannot test the wrong action.
  await page.locator('button').nth(2).click();
  const quoteButton = page.locator('button').nth(10);
  await quoteButton.hover();
  await page.getByText('Block Quote', { exact: true }).waitFor();
  await page.getByText('Save', { exact: true }).click();
  await page.waitForFunction(() => window.messageEditTests.snapshot().sends.length === 1);
  await quoteButton.click();
  await page.evaluate(() => window.messageEditTests.succeed());
  await page.waitForFunction(
    () => document.querySelector('[data-slate-editor]')?.getAttribute('contenteditable') === 'true'
  );
  assert.equal(await editor.innerText(), 'Keep my later formatting');
  assert.equal(await page.evaluate(() => window.messageEditTests.snapshot().open), true);
  await page.getByText('Save', { exact: true }).click();
  await page.waitForFunction(() => window.messageEditTests.snapshot().sends.length === 2);
  const laterSends = await page.evaluate(() => window.messageEditTests.snapshot().sends);
  assert.notDeepEqual(laterSends[0].content, laterSends[1].content);
  assert.match(laterSends[1].content.formatted_body, /<blockquote>/);
  await page.evaluate(() => window.messageEditTests.succeed());
  await editor.waitFor({ state: 'detached' });
  await clean('formatting during a save');

  // The up arrow in the empty room composer edits the newest message, also
  // while that one is still on its way: never the older sent one.
  // A busy machine runs short timers late: here every 10 ms timer waits
  // 400 ms, so an editor that takes focus only on a later turn (as Slate
  // does while changes are pending) is caught every time instead of once
  // in a while, with what is typed going to the room composer.
  await page.addInitScript(() => {
    const later = window.setTimeout;
    Object.assign(window, {
      setTimeout: (run, wait, ...args) => later(run, wait === 10 ? 400 : wait, ...args),
    });
  });
  await page.goto(`${base}/tests/message-edit.html?pick`);
  const pickComposer = page.locator('[data-editable-name="RoomInput"]');
  const pickEditor = page.locator('[data-slate-editor]:not([data-editable-name])');
  await pickComposer.click();
  await page.keyboard.press('ArrowUp');
  await pickEditor.waitFor();
  assert.equal(await pickEditor.innerText(), 'Original message');
  // Shown with its text, it has the focus: the next keys are typed in it.
  assert.ok(
    await pickEditor.evaluate((element) => element === document.activeElement),
    'the editor opened without the focus'
  );
  assert.equal(await page.evaluate(() => window.messageEditTests.snapshot().pickedId), 'item-1');
  // The echo becomes the sent event while its editor is open: the same
  // editor stays, with the draft and the caret where the user left them.
  await page.keyboard.press('End');
  await page.keyboard.type(', revised');
  await pickEditor.evaluate((element) => {
    element.dataset.kept = 'yes';
  });
  await page.evaluate(() => window.messageEditTests.acknowledge());
  await page.waitForFunction(() => window.messageEditTests.committed().eventId === '$original');
  await page.keyboard.type(' twice');
  assert.equal(await pickEditor.innerText(), 'Original message, revised twice');
  assert.equal(await pickEditor.getAttribute('data-kept'), 'yes');
  assert.equal(await pickEditor.getAttribute('contenteditable'), 'true');
  await page.getByText('Save', { exact: true }).click();
  await page.waitForFunction(() => window.messageEditTests.snapshot().sends.length === 1);
  const picks = await page.evaluate(() => window.messageEditTests.snapshot().sends);
  assert.equal(picks[0].itemId, 'item-1');
  assert.equal(picks[0].content.body, 'Original message, revised twice');
  await page.evaluate(() => window.messageEditTests.succeed());
  await pickEditor.waitFor({ state: 'detached' });
  await clean('the up arrow on a message on its way');

  // A picture still uploading cannot be changed yet: the up arrow passes it
  // for the newest message it can edit.
  await page.goto(`${base}/tests/message-edit.html?pick&media`);
  await pickComposer.click();
  await page.keyboard.press('ArrowUp');
  await pickEditor.waitFor();
  assert.equal(await page.evaluate(() => window.messageEditTests.snapshot().pickedId), 'item-1');
  assert.equal(await pickEditor.innerText(), 'Original message');
  await page.getByText('Cancel', { exact: true }).click();
  await pickEditor.waitFor({ state: 'detached' });
  await clean('the up arrow past an upload');

  // On a phone the message is edited in the room composer. Cancel while its
  // save runs asks the backend to stop that save, by its ID, as the inline
  // editor's does; the save then ends as stopped, which shows nothing.
  const phone = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; SM-S911U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    viewport: { width: 412, height: 860 },
  });
  const touchPage = await phone.newPage();
  const touchErrors = [];
  touchPage.on('pageerror', (error) => touchErrors.push(error.message));
  await touchPage.goto(`${base}/tests/message-edit.html?touch`);
  const touchComposer = touchPage.locator('[data-editable-name="RoomInput"]');
  await touchPage.getByText('Editing Message', { exact: true }).waitFor();
  assert.equal(await touchComposer.innerText(), 'Original message');
  await touchComposer.fill('Canceled on a phone');
  await touchPage.getByLabel('Send', { exact: true }).click();
  await touchPage.waitForFunction(() => window.messageEditTests.snapshot().sends.length === 1);
  await touchPage.getByText('Saving edit…', { exact: true }).waitFor();
  await touchPage.getByLabel('Cancel editing', { exact: true }).click();
  await touchPage.waitForFunction(() => window.messageEditTests.snapshot().cancels.length === 1);
  const touchCanceled = await touchPage.evaluate(() => window.messageEditTests.snapshot());
  assert.equal(typeof touchCanceled.sends[0].editId, 'string');
  assert.equal(touchCanceled.sends[0].showHidden, true);
  assert.deepEqual(touchCanceled.cancels, [{ editId: touchCanceled.sends[0].editId }]);
  const touchAnswered = await touchPage.evaluate(() => window.mockBackend.answered());
  await touchPage.evaluate(() => window.messageEditTests.stop());
  await touchPage.waitForFunction((count) => window.mockBackend.answered() > count, touchAnswered);
  await touchPage.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)))
  );
  assert.equal(await touchPage.getByText('Failed to save edit', { exact: true }).count(), 0);
  assert.equal(await touchPage.getByText('Editing Message', { exact: true }).count(), 0);
  assert.deepEqual(touchErrors, []);
  assert.deepEqual(await touchPage.evaluate(() => window.mockBackend.unhandled()), []);
  await phone.close();
  console.log(
    'Message edit: beside the room composer, saving a pending echo, failed save, draft retention, retry, cancel that stops the save, formatting during a save, the up arrow on a message on its way (kept across its send), past an upload, and cancel on a phone passed.'
  );
} finally {
  await browser.close();
}
