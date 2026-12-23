// A tall screenshot reduced for its timeline tile: when the tile grows (a
// wider window, dragged larger) or moves to a denser screen, the reduced
// picture is made again, once the size settles, and replaces the one shown
// in the same image without a blank frame; a tile that shrinks keeps it.
// Once reduced, the tile never draws the original again.
import assert from 'node:assert/strict';
import { answerPictures } from './support/answeredPictures.mjs';
import { isChromium, openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.INLINE_PREVIEW_TEST_BROWSER ?? 'msedge');
const base = process.env.INLINE_PREVIEW_TEST_URL ?? 'http://127.0.0.1:8082';
const viewport = { width: 1000, height: 800 };
try {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  // A 1080x6000 screenshot with detail across it, made by the browser.
  await page.goto('about:blank');
  const screenshot = Buffer.from(
    await page.evaluate(async () => {
      const canvas = new OffscreenCanvas(1080, 6000);
      const ctx = canvas.getContext('2d');
      for (let y = 0; y < 6000; y += 40) {
        ctx.fillStyle = `hsl(${(y / 6000) * 360}, 70%, ${y % 80 === 0 ? 40 : 70}%)`;
        ctx.fillRect(0, y, 1080, 40);
      }
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
      return btoa(binary);
    }),
    'base64'
  );
  let fetched = 0;
  await answerPictures(page, screenshot, () => {
    fetched += 1;
  });

  const run = (name, ...values) =>
    page.evaluate(({ method, args }) => window.inlinePreviewTests[method](...args), {
      method: name,
      args: values,
    });
  /** Waits until the picture drawn is `width` pixels across. */
  const drawnAt = async (width, what) => {
    const until = Date.now() + 10_000;
    for (;;) {
      const drawn = await run('drawn');
      if (drawn?.width === width) return drawn;
      if (Date.now() > until)
        assert.fail(`${what}: drawn ${JSON.stringify(drawn)}, wanted ${width}`);
      await page.waitForTimeout(50);
    }
  };
  /** The frames since `watch`: never blank, never another image, never a shift. */
  const steady = (watch, what) => {
    assert.ok(watch.frames > 10, `${what}: frames watched`);
    assert.equal(watch.blank, 0, `${what}: blank frames`);
    assert.equal(watch.remounted, 0, `${what}: the image was mounted again`);
    assert.equal(watch.shifted, 0, `${what}: the tile changed height`);
    assert.ok(watch.widest < 1080, `${what}: the original was drawn`);
  };

  await page.goto(`${base}/tests/inline-preview.html`);
  await page.waitForFunction(() => window.inlinePreviewTests);
  await run('mount');

  // 200x300 at 1x: reduced to the tile's width (rounded up to 208).
  const first = await drawnAt(208, 'reduced for the first tile');
  assert.equal(first.height, Math.ceil((6000 * 208) / 1080));

  // A window dragged wider: the tile grows in many small steps; the picture
  // is made again once, after the size settles, in the same image.
  await run('watch');
  await run('drag', [210, 225, 240, 255, 270, 285, 300], 300);
  await drawnAt(304, 'reduced again for the wider tile');
  await page.waitForTimeout(600);
  let watch = await run('unwatch');
  steady(watch, 'growing');
  assert.equal(watch.srcs.length, 2, `one new picture for the drag: ${watch.srcs.length - 1}`);

  // A denser screen: the same tile, of the same CSS size, needs twice the
  // pixels. (Headless Chromium reports a ratio emulated alone only once the
  // window changes too, as a window moved to another screen does.)
  // Playwright gives other browsers no way to move a page to another screen.
  const denser = isChromium(browser);
  if (denser) {
    await run('watch');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width + 20,
      height: viewport.height,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await drawnAt(608, 'reduced again for the denser screen');
    await page.waitForTimeout(600);
    watch = await run('unwatch');
    steady(watch, 'denser screen');
    assert.equal(watch.srcs.length, 2, `one new picture for the screen: ${watch.srcs.length - 1}`);
  } else console.log('SKIP the denser screen: it needs Chromium');

  // Smaller again: the sharper picture stays, and nothing is made.
  await run('watch');
  await run('resize', 200, 300);
  await page.waitForTimeout(1200);
  watch = await run('unwatch');
  steady(watch, 'shrinking');
  assert.equal(watch.srcs.length, 1, 'a smaller tile made a new picture');
  assert.equal((await run('drawn'))?.width, denser ? 608 : 304);

  assert.equal(fetched, 1, 'the original was fetched again');
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
  console.log(
    'inline-preview: a reduced picture follows its tile up, never down, with no blank frame.'
  );
} finally {
  await browser.close();
}
