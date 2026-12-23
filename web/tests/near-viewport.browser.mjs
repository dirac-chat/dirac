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
const ask = (url) => asked.push(new URL(url).pathname.split('/').pop());
// Answered in the page, not with `page.route`: that turns the browser's caches
// off, since Chromium 161 also the one a picture mounted again is drawn from.
await page.exposeFunction('askedForPicture', ask);
await page.addInitScript((picture) => {
  const { fetch } = window;
  const bytes = Uint8Array.from(atob(picture), (char) => char.charCodeAt(0));
  window.fetch = async (input, init) => {
    const { url } = new Request(input, init);
    if (!url.includes('/__media/')) return fetch(input, init);
    await Reflect.get(window, 'askedForPicture')(url);
    return new Response(bytes.slice(), { headers: { 'content-type': 'image/png' } });
  };
}, graphic.toString('base64'));
// One asked for past `fetch`, as by an address given to an image.
page.on('request', (request) => {
  if (request.url().includes('/__media/')) ask(request.url());
});
const run = (name, ...values) =>
  page.evaluate(({ method, args }) => window.nearViewportTests[method](...args), {
    method: name,
    args: values,
  });
const shows = (name) => page.waitForFunction((n) => window.nearViewportTests.shows(n), name);
/** Gives a picture that should not load the time it would have taken to. */
const quiet = () => page.waitForTimeout(1500);

/**
 * Mounts `name` again a few times and tells of each time how many colors the
 * first frame the browser drew after it has in the picture's place: one means
 * the place was empty. A mark turned in the same task tells that frame.
 */
const drawnAfterRemounts = async (name) => {
  const place = await page.locator(`[data-picture="${name}"]`).boundingBox();
  const cdp = await page.context().newCDPSession(page);
  let frames = [];
  cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
    frames.push(data);
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined);
  });
  const reader = await browser.newPage();
  /** @returns {Promise<{ mark: string, colors: number }>} */
  const read = (frame) =>
    reader.evaluate(
      async ({ data, box }) => {
        const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
        if (!context) throw new Error('No canvas to read the frame with');
        context.drawImage(bitmap, 0, 0);
        const at = (x, y, width, height) => {
          const { data: pixels } = context.getImageData(x, y, width, height);
          return new Set(new Uint32Array(pixels.buffer));
        };
        const [mark] = at(bitmap.width - 10, bitmap.height - 10, 1, 1);
        return {
          mark: (mark & 0xffffff).toString(16),
          colors: at(box.x, box.y, box.width, box.height).size,
        };
      },
      { data: frame, box: place }
    );
  const drawn = [];
  await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
  for (let round = 0; round < 6; round += 1) {
    const [color, mark] = round % 2 ? ['rgb(0, 0, 255)', 'ff0000'] : ['rgb(255, 0, 0)', 'ff'];
    frames = [];
    /* eslint-disable no-await-in-loop */
    await page.evaluate(
      ([picture, background]) => {
        const id = 'turned-with-the-remount';
        const el = document.getElementById(id) ?? document.createElement('div');
        el.id = id;
        el.style.cssText = `position: fixed; right: 0; bottom: 0; width: 40px; height: 40px; background: ${background}`;
        document.body.append(el);
        return window.nearViewportTests.remountAndLook(picture);
      },
      [name, color]
    );
    await page.waitForTimeout(300);
    const seen = await Promise.all(frames.map(read));
    drawn.push(seen.find((frame) => frame.mark === mark)?.colors);
    /* eslint-enable no-await-in-loop */
  }
  await cdp.send('Page.stopScreencast');
  await cdp.detach();
  await reader.close();
  return drawn;
};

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
  // What a person sees, where the browser hands out the frames it draws.
  if (browser.browserType().name() === 'chromium') {
    const drawn = await drawnAfterRemounts('kept');
    assert.ok(
      drawn.every((colors) => colors !== undefined && colors > 1),
      `colors in the first frame drawn after each remount: ${JSON.stringify(drawn)}`
    );
    assert.deepEqual(asked, []);
  }

  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
  console.log('near-viewport: all passed');
} finally {
  await browser.close();
}
