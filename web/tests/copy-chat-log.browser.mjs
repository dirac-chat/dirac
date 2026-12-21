import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const url = process.env.COPY_LOG_TEST_URL ?? 'http://127.0.0.1:8099';
const browser = await openHarnessBrowser(process.env.COPY_LOG_TEST_BROWSER ?? 'msedge');
const errors = [];

for (const layout of ['', '?compact']) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${url}/tests/copy-chat-log.html${layout}`);
  await page.locator('#third-body').waitFor();
  // The bar with quick reactions is on the row, as when a drag ends there.
  await page.locator('#third-body').hover();
  await page.getByLabel('Add reaction').last().waitFor();

  /** Selects from one node to another and presses the copy keys. */
  const copy = async (from, to, fromOffset = 0) => {
    await page.evaluate(
      ([start, end, offset]) => {
        window.copied = undefined;
        document.addEventListener(
          'copy',
          (event) => {
            window.copied = {
              log: event.defaultPrevented ? event.clipboardData.getData('text/plain') : undefined,
              native: window.getSelection().toString(),
            };
          },
          { once: true }
        );
        const range = document.createRange();
        const first = document.querySelector(start);
        if (offset) range.setStart(first.firstChild, offset);
        else range.setStartBefore(first);
        range.setEndAfter(document.querySelector(end));
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      },
      [from, to, fromOffset]
    );
    await page.keyboard.press('ControlOrMeta+c');
    await page.waitForFunction(() => window.copied);
    return page.evaluate(() => window.copied);
  };
  const time = await page.locator('[data-item-id="first"] time').innerText();
  const rest = [
    'Two spaces',
    'and bold',
    'text',
    `Bob — ${time}`,
    '> Ada: It streams fine',
    'if x:',
    '    y()',
    ':wave: ok',
  ];

  const whole = await copy('[data-item-id="first"]', '[data-item-id="third"]');
  assert.deepEqual(whole.log?.split('\n'), [`Ada — ${time}`, 'It happens with thinking', ...rest]);

  // Begun inside a message: what is selected of it, without a sender line.
  const partial = await copy('#first-body', '[data-item-id="third"]', 'It '.length);
  assert.deepEqual(partial.log?.split('\n'), ['happens with thinking', ...rest]);

  // Text of one message stays the browser's copy, which keeps its formatting.
  const one = await copy('#first-body', '#first-body');
  assert.equal(one.log, undefined);
  assert.equal(one.native.trim(), 'It happens with thinking');

  // The bar and the reactions are never part of a selection.
  const native = await copy('[data-item-id="third"]', '[data-item-id="third"]');
  assert.doesNotMatch(native.native, /\p{Extended_Pictographic}/u);

  await page.locator('#composer').selectText();
  await page.evaluate(() => {
    document.addEventListener('copy', (event) => {
      window.composerCopy = event.defaultPrevented;
    });
  });
  await page.keyboard.press('ControlOrMeta+c');
  assert.equal(await page.evaluate(() => window.composerCopy), false);
  await page.close();
}

assert.deepEqual(errors, []);
await browser.close();
console.log('copy-chat-log: ok');
