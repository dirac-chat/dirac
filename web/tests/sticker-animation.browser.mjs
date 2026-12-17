// Uses the production timeline sticker renderer and checks painted frames.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

// Opaque red/green/blue frames, 512 px, 200 ms each, looping forever.
// Transparent artwork alone misses a still poster covering the playback layer.
const animation = await readFile(
  new URL('./fixtures/pack-media/opaque-animation.webp', import.meta.url)
);
const browser = await openHarnessBrowser(process.env.PACK_TEST_BROWSER ?? 'msedge');
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/__media/**', (route) =>
    route.fulfill({ contentType: 'image/webp', body: animation })
  );
  await page.goto(`${process.env.PACK_TEST_URL ?? 'http://127.0.0.1:8082'}/tests/pack-media.html`);
  await page.waitForFunction(() => window.packTests);
  await page.evaluate(async () => {
    await window.packTests.reset();
    window.packTests.setting('mediaAutoLoad', 'always');
    window.packTests.mountSticker({
      mimetype: 'image/webp',
      is_animated: true,
      size: 125 * 1024,
      w: 512,
      h: 512,
      thumbnail_url: 'mxc://fixture/thumbnail',
      thumbnail_info: {
        mimetype: 'image/webp',
        is_animated: true,
        size: 25 * 1024,
        w: 128,
        h: 128,
      },
    });
  });
  await page.locator('img[data-pack-poster]').waitFor({ state: 'attached' });
  const img = page.locator('img:not([data-pack-poster])');
  await page.waitForFunction(() => {
    const image = document.querySelector('img:not([data-pack-poster])');
    return image?.complete && getComputedStyle(image).opacity === '1';
  });
  const frameCount = async (expectAnimated = false) => {
    const paintedFrames = new Set();
    for (let i = 0; i < 8; i += 1) {
      paintedFrames.add((await img.screenshot()).toString('base64'));
      if (expectAnimated && paintedFrames.size > 1) return paintedFrames.size;
      await page.waitForTimeout(55);
    }
    return paintedFrames.size;
  };
  assert.ok((await frameCount(true)) > 1, 'timeline paints only the still poster over the animation');
  assert.equal(await page.locator('[data-pack-poster]').isVisible(), false);
  await img.hover();
  assert.ok((await frameCount(true)) > 1, 'hover froze sticker playback');
  await page.mouse.move(900, 700);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForFunction(() => !document.querySelector('[data-pack-poster]'));
  assert.equal(await frameCount(), 1, 'reduced motion did not display a still frame');
  await img.focus();
  await page.waitForFunction(
    () => document.querySelector('[data-pack-poster]')?.style.visibility === 'hidden'
  );
  assert.ok((await frameCount(true)) > 1, 'focused preview did not reveal animation');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok((await frameCount(true)) > 1, 'mobile viewport froze sticker playback');
  // The shared emoji renderer must also remove its poster's stale pixels.
  await page.evaluate(() =>
    window.packTests.mountMedia(1, false, {
      mimetype: 'image/webp',
      is_animated: true,
      size: 125 * 1024,
      w: 512,
      h: 512,
    })
  );
  await page.waitForFunction(
    () => document.querySelector('[data-pack-poster]')?.style.visibility === 'hidden'
  );
  assert.ok((await frameCount(true)) > 1, 'emoji paints only a still frame');
  assert.deepEqual(errors, []);
  console.log('Visible sticker/emoji playback, hover/focus, reduced motion and mobile passed.');
} finally {
  await browser.close();
}
