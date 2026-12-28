// The row of link previews and pictures: when its arrows show, how far a press
// goes, and that nobody is moved by what joins or by what grows, but for whoever
// stands at its end. Needs no homeserver.
//
//   PREVIEW_STRIP_TEST_URL=http://127.0.0.1:8099 node tests/preview-strip.browser.mjs

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const base = process.env.PREVIEW_STRIP_TEST_URL ?? 'http://127.0.0.1:8099';
const browser = await openHarnessBrowser(process.env.PREVIEW_STRIP_TEST_BROWSER ?? 'msedge');
const page = await browser.newPage({ viewport: { width: 700, height: 500 } });
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));

const run = (name, ...values) =>
  page.evaluate(({ method, args }) => window.previewStrip[method](...args), {
    method: name,
    args: values,
  });
const back = page.getByRole('button', { name: 'Scroll Back', exact: true });
const forward = page.getByRole('button', { name: 'Scroll Forward', exact: true });
const arrows = async () => [await back.count(), await forward.count()];
/** The time in which sizes are told and followed. */
const settled = () => page.waitForTimeout(300);
const cards = (...widths) =>
  widths.map((width, index) => ({ name: ['one', 'two', 'three', 'four'][index], width }));
const near = (value, wanted) =>
  assert.ok(Math.abs(value - wanted) <= 2, `${value} is not near ${wanted}`);

try {
  await page.goto(`${base}/tests/preview-strip.html`);
  await page.waitForFunction(() => window.previewStrip);

  // One alone has no arrows, whatever its width. It stays the same as another joins it.
  await run('show', cards(900));
  await settled();
  assert.deepEqual(await arrows(), [0, 0]);
  await run('show', cards(900, 200));
  assert.deepEqual(await run('mounted'), ['two']);
  await forward.waitFor();
  assert.deepEqual(await arrows(), [0, 1]);

  // What fits has none either. As a picture in it grows, it stays at its start,
  // and the arrow that comes does not move what stands below.
  await run('show', []);
  await run('show', cards(200, 200));
  await settled();
  assert.deepEqual(await arrows(), [0, 0]);
  const below = await run('below');
  await run('widen', 'two', 700);
  await forward.waitFor();
  await settled();
  assert.equal(await run('at'), 0);
  assert.deepEqual(await arrows(), [0, 1]);
  assert.equal(await run('below'), below);

  // A press goes on by a good part of what is seen, and to the end at most.
  await run('show', []);
  await run('show', cards(400, 400, 400));
  await forward.click();
  await back.waitFor();
  await page.waitForTimeout(1000);
  near(await run('at'), 500 / 1.3);
  assert.deepEqual(await arrows(), [1, 1]);
  await forward.click();
  await forward.waitFor({ state: 'detached' });
  await page.waitForTimeout(1000);
  near(await run('at'), await run('end'));
  assert.deepEqual(await arrows(), [1, 0]);

  // At the end, one goes along with what grows there.
  await run('widen', 'three', 700);
  await settled();
  near(await run('at'), 400 + 8 + 400 + 8 + 700 - 500);
  near(await run('at'), await run('end'));
  assert.deepEqual(await arrows(), [1, 0]);

  // What joins moves nobody, and no more does what grows after it.
  const at = await run('at');
  await run('show', cards(400, 400, 700, 300));
  assert.deepEqual(await run('mounted'), ['four']);
  await forward.waitFor();
  await settled();
  assert.equal(await run('at'), at);
  await run('widen', 'four', 500);
  await settled();
  assert.equal(await run('at'), at);
  assert.deepEqual(await arrows(), [1, 1]);

  // Nor is anyone moved in the middle of it.
  await run('scrollTo', 300);
  await run('widen', 'four', 800);
  await settled();
  assert.equal(await run('at'), 300);
  await back.click();
  await back.waitFor({ state: 'detached' });
  await page.waitForTimeout(1000);
  assert.equal(await run('at'), 0);

  // In lines nothing scrolls, and the cards stay the same.
  await run('show', cards(300, 300, 300), true);
  assert.deepEqual(await run('mounted'), []);
  await settled();
  assert.deepEqual(await arrows(), [0, 0]);
  const tops = await page
    .locator('[data-card]')
    .evaluateAll((all) => all.map((one) => one.getBoundingClientRect().top));
  assert.equal(new Set(tops).size, 3, 'each in a line of its own');

  assert.deepEqual(errors, []);
  console.log('preview-strip: all passed');
} finally {
  await browser.close();
}
