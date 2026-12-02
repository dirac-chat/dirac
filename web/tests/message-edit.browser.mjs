import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({
  channel: process.env.EDITOR_TEST_BROWSER ?? 'msedge',
  headless: true,
});
const base = process.env.EDITOR_TEST_URL ?? 'http://127.0.0.1:8082';
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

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
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);

  // Saving a message whose send is still pending edits it at once: the
  // backend edits the queued send, so the UI does not wait for the echo.
  await page.goto(`${base}/tests/message-edit.html`);
  const editor = page.locator('[data-slate-editor]');
  await editor.fill('Revised message');
  await page.getByText('Save', { exact: true }).click();
  await page.waitForFunction(() => window.messageEditTests.snapshot().sends.length === 1);
  assert.equal(await editor.getAttribute('contenteditable'), 'false');
  // The echo becoming the remote event while the save runs does not reseed
  // the editor or stop the save.
  await page.evaluate(() => window.messageEditTests.acknowledge());
  assert.equal(await editor.getAttribute('contenteditable'), 'false');
  assert.equal(await editor.innerText(), 'Revised message');
  await page.evaluate(() => window.messageEditTests.fail());
  await page.getByText('Failed to save edit', { exact: true }).waitFor();
  assert.equal(await editor.getAttribute('contenteditable'), 'true');
  assert.equal(await editor.innerText(), 'Revised message');

  // A replacement item object for the same message must not reseed Slate.
  await page.evaluate(() => window.messageEditTests.rerender());
  await page.waitForTimeout(100);
  assert.equal(await editor.innerText(), 'Revised message');
  await page.getByText('Save', { exact: true }).click();
  await page.waitForFunction(() => window.messageEditTests.snapshot().sends.length === 2);
  const sends = await page.evaluate(() => window.messageEditTests.snapshot().sends);
  for (const edit of sends) {
    assert.equal(edit.roomId, '!edits:example.org');
    assert.deepEqual(edit.focus, { t: 'live' });
    assert.equal(edit.itemId, 'item-1');
    assert.equal(edit.content.body, 'Revised message');
    assert.equal(edit.content.msgtype, 'm.text');
    // The backend adds the relation; the content is the new content only.
    assert.equal(edit.content['m.relates_to'], undefined);
    assert.equal(edit.content['m.new_content'], undefined);
  }
  await page.evaluate(() => window.messageEditTests.succeed());
  await editor.waitFor({ state: 'detached' });

  // Cancel while a save runs closes the editor; the answer that arrives
  // afterwards changes nothing.
  await page.reload();
  await editor.fill('Cancelled edit');
  await page.getByText('Save', { exact: true }).click();
  await page.waitForFunction(() => window.messageEditTests.snapshot().sends.length === 1);
  await page.getByText('Cancel', { exact: true }).click();
  await editor.waitFor({ state: 'detached' });
  await page.evaluate(() => window.messageEditTests.succeed());
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => window.messageEditTests.snapshot().open), false);
  assert.equal(await page.evaluate(() => window.messageEditTests.snapshot().sends.length), 1);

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
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
  console.log(
    'Message edit: beside the room composer, saving a pending echo, failed save, draft retention, retry, cancel, and formatting during a save passed.'
  );
} finally {
  await browser.close();
}
