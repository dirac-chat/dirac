// Run with a local Vite server: NEAR_VIEWPORT_TEST_URL=http://127.0.0.1:8082 node tests/near-viewport.browser.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.NEAR_VIEWPORT_TEST_BROWSER ?? 'msedge');
const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const base = process.env.NEAR_VIEWPORT_TEST_URL ?? 'http://127.0.0.1:8082';
const graphic = await readFile(new URL('./fixtures/pack-media/graphic.png', import.meta.url));
/** The pictures asked of the homeserver, by name. */
let asked = [];
await page.route('**/__media/**', async (route) => {
  asked.push(new URL(route.request().url()).pathname.split('/').pop());
  await route.fulfill({ contentType: 'image/png', body: graphic });
});
const run = (name, ...values) =>
  page.evaluate(({ method, args }) => window.nearViewportTests[method](...args), {
    method: name,
    args: values,
  });
const shows = (name) => page.waitForFunction((n) => window.nearViewportTests.shows(n), name);
/** Gives a picture that should not load the time it would have taken to. */
const quiet = () => page.waitForTimeout(1500);

try {
  await page.goto(`${base}/tests/near-viewport.html`);
  await page.waitForFunction(() => window.nearViewportTests);

  // A strip narrower than its pictures: the one past its edge loads with
  // the others, as soon as the strip is in view, without being scrolled to.
  await run('mount', { strip: ['first', 'second', 'third'] });
  assert.ok(await run('pastStripEdge', 'third'), 'the last picture is not past the edge');
  await shows('first');
  await shows('third');

  // A picture far down the list is not fetched until the list is scrolled
  // near it; one in a part that is not displayed, not until it is.
  asked = [];
  await run('mount', { top: ['near'], far: 'far', hidden: 'tucked' });
  await shows('near');
  await quiet();
  assert.deepEqual(asked, ['near']);
  await run('showHidden');
  await shows('tucked');
  await run('scrollFar');
  await shows('far');

  // Mounted again with its bytes in the memory cache, a picture is drawn in
  // the first frame, by the same address, and nothing is fetched again.
  await run('mount', { top: ['kept'] });
  await shows('kept');
  const before = await run('src', 'kept');
  asked = [];
  const look = await run('remountAndLook', 'kept');
  assert.equal(look.src, before, 'the picture is not in the first frame after the remount');
  assert.ok(look.shows, 'the picture is not drawn in the first frame after the remount');
  await quiet();
  assert.deepEqual(asked, []);

  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
  console.log('near-viewport: all passed');
} finally {
  await browser.close();
}
