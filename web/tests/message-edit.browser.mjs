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

  await page.goto(`${base}/tests/message-edit.html`);
  const editor = page.locator('[data-slate-editor]');
  await editor.fill('Revised message');
  await page.getByText('Save', { exact: true }).click();
  assert.equal(await editor.getAttribute('contenteditable'), 'false');
  assert.equal(await page.evaluate(() => window.messageEditTests.snapshot().sends.length), 0);
  await page.evaluate(() => window.messageEditTests.acknowledge());
  await page.waitForFunction(() => window.messageEditTests.snapshot().sends.length === 1);
  await page.evaluate(() => window.messageEditTests.fail());
  await page.getByText('Failed to save edit', { exact: true }).waitFor();
  assert.equal(await editor.getAttribute('contenteditable'), 'true');
  assert.equal(await editor.innerText(), 'Revised message');

  // A replacement MatrixEvent object for the same message must not reseed Slate.
  await page.evaluate(() => window.messageEditTests.rerender());
  assert.equal(await editor.innerText(), 'Revised message');
  await page.getByText('Save', { exact: true }).click();
  await page.waitForFunction(() => window.messageEditTests.snapshot().sends.length === 2);
  const sends = await page.evaluate(() => window.messageEditTests.snapshot().sends);
  for (const content of sends) {
    assert.equal(content['m.relates_to'].event_id, '$original');
    assert.equal(content['m.new_content'].body, 'Revised message');
  }
  await page.evaluate(() => window.messageEditTests.succeed());
  await editor.waitFor({ state: 'detached' });

  await page.reload();
  await editor.fill('Cancelled edit');
  await page.getByText('Save', { exact: true }).click();
  await page.getByText('Cancel', { exact: true }).click();
  await editor.waitFor({ state: 'detached' });
  await page.evaluate(() => window.messageEditTests.acknowledge());
  assert.equal(await page.evaluate(() => window.messageEditTests.snapshot().sends.length), 0);

  // Toolbar actions mutate Slate directly, even when Editable is read-only.
  await page.reload();
  await editor.fill('Keep my later formatting');
  // These icon buttons have no accessible labels. Verify the quote tooltip
  // before using its position so a toolbar layout change cannot test the wrong action.
  await page.locator('button').nth(2).click();
  const quoteButton = page.locator('button').nth(10);
  await quoteButton.hover();
  await page.getByText('Block Quote', { exact: true }).waitFor();
  await page.evaluate(() => window.messageEditTests.acknowledge());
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
  assert.notDeepEqual(laterSends[0]['m.new_content'], laterSends[1]['m.new_content']);
  await page.evaluate(() => window.messageEditTests.succeed());
  await editor.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  console.log(
    'Message edit: beside the room composer, pending ID swap, failed save, draft retention, retry, and success passed.'
  );
} finally {
  await browser.close();
}
