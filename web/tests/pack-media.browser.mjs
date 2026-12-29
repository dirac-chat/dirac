// Run with a local Vite server: PACK_TEST_URL=http://127.0.0.1:8082 npm run test:pack-media:browser
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { eventually } from './support/homeserver.mjs';
import { holdRequests } from './support/matrixProxy.mjs';

const browser = await openHarnessBrowser(process.env.PACK_TEST_BROWSER ?? 'msedge');
const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const base = process.env.PACK_TEST_URL ?? 'http://127.0.0.1:8082';
const fixture = new URL('./fixtures/pack-media/graphic.png', import.meta.url);
const graphic = await readFile(fixture);
const animation = await readFile(new URL('./fixtures/pack-media/animation.gif', import.meta.url));
let requests = [];
let failThumbnail = false;
let corruptThumbnail = false;
let animatedResponses = false;
let stillThumbnails = false;
let failOriginal = false;
let refuseAll = 0;
/** While set, every picture waits for it. */
let held;
const run = (method, ...args) =>
  page.evaluate(({ method, args }) => window.packTests[method](...args), { method, args });
await page.route('**/__media/**', async (route) => {
  const request = route.request();
  requests.push({
    url: request.url(),
    authorization: request.headers().authorization,
    bytes: graphic.length,
  });
  await held;
  const thumbnail = new URL(request.url()).searchParams.get('width');
  const [, uploaded] = new URL(request.url()).pathname.match(/__media\/(uploaded\/\d+)$/) ?? [];
  const own = uploaded && (await run('uploadedFile', `mxc://${uploaded}`));
  const animated = animatedResponses && !(thumbnail && stillThumbnails);
  if (refuseAll) await route.fulfill({ status: refuseAll, body: 'Refused' });
  else if (failThumbnail && thumbnail) await route.fulfill({ status: 404, body: 'No thumbnail' });
  else if (failOriginal && !thumbnail) await route.fulfill({ status: 404, body: 'No original' });
  else if (corruptThumbnail && thumbnail)
    await route.fulfill({ contentType: 'image/png', body: 'broken' });
  // A picture that was uploaded comes back as it is: a browser may keep none itself.
  else if (own) await route.fulfill({ contentType: own.type, body: Buffer.from(own.bytes) });
  else
    await route.fulfill({
      contentType: animated ? 'image/gif' : 'image/png',
      body: animated ? animation : graphic,
    });
});
const selectFile = async (path) => {
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Add pictures', exact: true }).click();
  await (await chooser).setFiles(path);
};
const save = page.getByRole('button', { name: 'Save', exact: true });
/** What was chosen is in the pack, and can be saved with it. */
const ready = () => save.and(page.locator(':enabled')).waitFor();
/** Compressed, as far as it could be. */
const shrunk = () =>
  page.getByText(/^(Picture updated\. Save to use the new file|No files changed)\.$/).waitFor();
try {
  await page.goto(`${base}/tests/pack-media.html`);
  await page.waitForFunction(() => window.packTests);
  // Vite can discover the animation worker's dependencies on its first run.
  let codecs;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      codecs = await run('codecs');
      break;
    } catch (error) {
      if (!String(error).includes('Execution context was destroyed')) throw error;
      await page.waitForFunction(() => window.packTests);
    }
  }
  assert.ok(codecs);
  console.log('Codec fixtures:', JSON.stringify(codecs));
  console.log('GIF timing:', await run('gifTiming'));
  await run('reset');
  console.log('Upload checks:', await run('uploadChecks'));
  assert.deepEqual(await run('orientation'), { w: 60, h: 120 });
  await run('reset');
  await run('mountPack');
  await selectFile(fixture.pathname.replace(/^\/(\w:)/, '$1'));
  await ready();
  assert.ok((await run('uploads'))[0].size < graphic.length);
  assert.equal((await run('applied')).length, 0);
  await save.click();
  await page.waitForFunction(() => window.packTests.applied().length === 1);
  let saved = (await run('applied'))[0].draft;
  assert.equal(saved.images.graphic.info.w, 256);
  assert.equal(saved.images.graphic.info.is_animated, false);
  assert.equal(await page.getByRole('dialog').count(), 0);
  await run('reset');
  await run('failUploads', true);
  await run('mountPack');
  await selectFile(fixture.pathname.replace(/^\/(\w:)/, '$1'));
  const again = page.getByRole('button', { name: 'Try graphic.png again', exact: true });
  await again.waitFor();
  assert.equal((await run('applied')).length, 0);
  await run('failUploads', false);
  await again.click();
  await ready();
  await run('reset');
  // The upload waits until the suite releases it, so Cancel always reaches it
  // in flight; released after the cancel, it would finish if not stopped.
  await run('holdUploads');
  await run('mountPack');
  await selectFile(fixture.pathname.replace(/^\/(\w:)/, '$1'));
  await page.getByRole('status').filter({ hasText: 'Uploading' }).waitFor();
  await page.waitForFunction(() => window.packTests.heldUploads() === 1);
  await page.getByRole('button', { name: 'Cancel graphic.png', exact: true }).click();
  await page.waitForFunction(() => window.packTests.abortedUploads() === 1);
  await run('releaseUploads');
  await page.getByRole('status').filter({ hasText: 'Uploading' }).waitFor({ state: 'detached' });
  assert.equal((await run('uploads')).length, 0);
  assert.equal(await save.count(), 0);
  await run('reset');
  await run('mountPack', false, true);
  const shrinkAll = page.getByRole('button', { name: 'Compress all pictures in this pack' });
  await page.getByText(':smile:').waitFor();
  assert.equal(await shrinkAll.count(), 0);
  await run('mountPack', true, true);
  await shrinkAll.click();
  await shrunk();
  await ready();
  await save.click();
  await page.waitForFunction(() => window.packTests.applied().length === 1);
  saved = (await run('applied'))[0].draft;
  assert.equal(saved.images.smile.body, 'Original description');
  assert.equal(saved.images.smile.vendor, 'preserved');
  assert.equal(saved.images.smile.info['vendor.license'], 'CC0');
  const count = (await run('uploads')).length;
  await save.waitFor({ state: 'detached' });
  assert.equal(await page.getByText(/^Picture updated/).count(), 0, 'still says to save');
  await shrinkAll.click();
  await page.getByText('No files changed.').waitFor();
  // Why is said at the picture, though there is nothing to save.
  await page.getByText(/Compression wouldn’t save much space/).waitFor();
  assert.equal(await save.count(), 0);
  assert.equal((await run('uploads')).length, count);
  // Nor from the file the homeserver has, where the browser kept none.
  await run('forget');
  requests = [];
  await shrinkAll.click();
  await eventually(() => requests.some(({ url }) => url.includes('/uploaded/')));
  await page.getByText('No files changed.').waitFor();
  assert.equal((await run('uploads')).length, count);
  await run('reset');
  requests = [];
  const results = await Promise.all(Array.from({ length: 12 }, () => run('resolve')));
  assert.ok(results.every(Boolean));
  assert.equal(
    requests.length,
    1,
    'cross-surface unknown original requests should deduplicate into one transfer'
  );
  // In a browser the service worker authorizes media requests, not the page.
  assert.equal(requests[0].authorization, undefined);
  assert.equal(await run('disk'), false, 'unknown emoji persisted');
  const coldBytes = requests.reduce((sum, r) => sum + r.bytes, 0);
  await run('resolve', { allowNetwork: false });
  assert.equal(requests.length, 1, 'warm load should use cache');
  await run('reset');
  requests = [];
  assert.equal(await run('resolve', { allowNetwork: false }), undefined);
  assert.equal(requests.length, 0);
  failThumbnail = true;
  // A known-still image asks for the thumbnail first; its failure must fall back.
  const knownStill = { info: { is_animated: false } };
  assert.ok(await run('resolve', knownStill), 'auto-load did not fall back to original');
  const failedRequests = requests.length;
  await run('resolve', knownStill);
  assert.equal(requests.length, failedRequests, 'failed thumbnail retried immediately');
  assert.ok(await run('resolve', { ...knownStill, manual: true }));
  failThumbnail = false;
  await run('reset');
  requests = [];
  corruptThumbnail = true;
  const staticInfo = { size: graphic.length, w: 768, h: 512, is_animated: false };
  assert.equal((await run('resolve', { info: staticInfo, persist: true })).size, graphic.length);
  assert.equal(await run('thumbnailOnDisk'), false, 'undecodable thumbnail persisted');
  assert.ok(
    requests.some((request) => !new URL(request.url).searchParams.get('width')),
    'valid original was not tried after corrupt thumbnail'
  );
  assert.equal((await run('resolve', { info: staticInfo, manual: true })).size, graphic.length);
  await run('reset');
  requests = [];
  await run('seedInvalidThumbnail');
  assert.equal((await run('resolve', { info: staticInfo, persist: true })).size, graphic.length);
  assert.equal(await run('thumbnailOnDisk'), false, 'old corrupt thumbnail was not evicted');
  await run('reset');
  requests = [];
  assert.ok(await run('resolve'), 'corrupt thumbnail left an auto-load placeholder');
  assert.ok(requests.some((request) => !new URL(request.url).searchParams.get('width')));
  await run('reset');
  requests = [];
  assert.equal(await run('resolve', { info: staticInfo, allowNetwork: false }), undefined);
  assert.equal(requests.length, 0, 'corrupt thumbnail fallback bypassed data saver');
  corruptThumbnail = false;
  await run('reset');
  requests = [];
  animatedResponses = true;
  stillThumbnails = true;
  const largeGif = {
    mimetype: 'image/gif',
    is_animated: true,
    size: 3 * 1024 * 1024,
    w: 768,
    h: 512,
  };
  assert.equal(
    (await run('resolve', { info: largeGif })).animated,
    false,
    'discarded valid still thumbnail'
  );
  assert.equal(requests.length, 1, 'still preview downloaded a large original automatically');
  assert.equal(
    (await run('resolve', { info: largeGif, allowNetwork: false })).animated,
    false,
    'offline still preview lost'
  );
  assert.equal(requests.length, 1);
  assert.equal(
    (await run('resolve', { info: largeGif, manual: true })).animated,
    true,
    'explicit preview did not load animation'
  );
  await run('reset');
  await run('setting', 'mediaAutoLoad', 'always');
  await page.mouse.move(900, 700);
  requests = [];
  await run('mountMedia', 1, false, largeGif);
  await page.locator('img:not([data-pack-poster])').waitFor();
  assert.ok(requests.every((request) => new URL(request.url).searchParams.get('width')));
  await page.locator('#root span[data-mxc]').first().hover();
  // `waitForFunction` takes the promise of an async condition for a yes.
  await eventually(() =>
    page.evaluate(async () => {
      const img = document.querySelector('img:not([data-pack-poster])');
      return !!img && (await (await fetch(img.src)).blob()).type === 'image/gif';
    })
  );
  assert.ok(
    requests.some((request) => !new URL(request.url).searchParams.get('width')),
    'hover did not upgrade the still preview'
  );
  await run('reset');
  failOriginal = true;
  assert.equal(
    (await run('resolve', { info: { ...largeGif, size: animation.length } })).animated,
    false,
    'failed original lost usable still fallback'
  );
  failOriginal = false;
  stillThumbnails = false;
  failThumbnail = true;
  await run('reset');
  await run('setting', 'mediaAutoLoad', 'always');
  await page.mouse.move(900, 700);
  // Both non-interactive drawer tiles and the actual timeline sticker component
  // must show a GIF without hover/click when the server has no usable thumbnail.
  await run('mountMedia', 1, false, largeGif);
  await page.locator('img:not([data-pack-poster])').waitFor();
  await run('reset');
  await run('mountSticker', largeGif);
  await page.locator('img:not([data-pack-poster])').waitFor();
  await run('reset');
  await run('setting', 'mediaAutoLoad', 'never');
  requests = [];
  await run('mountSticker', largeGif, false);
  await page.getByRole('button', { name: 'View', exact: true }).hover();
  await page.waitForTimeout(100);
  assert.equal(await page.locator('img:not([data-pack-poster])').count(), 0);
  assert.equal(requests.length, 0, 'hover bypassed data saver');
  // An emoji in a message is a part of its text, and waits for nobody.
  await run('reset');
  await run('mountMedia', 1, false, largeGif);
  await page.locator('img:not([data-pack-poster])').waitFor();
  failThumbnail = false;
  animatedResponses = false;
  await run('reset');
  requests = [];
  await run('setting', 'mediaAutoLoad', 'always');
  const asked = Date.now();
  await run('mountMedia', 400);
  await page.waitForFunction(() => document.querySelectorAll('img').length > 0);
  const took = Date.now() - asked;
  // No pack metadata: one bounded original request establishes animation status.
  // Only an original that takes a second has a still thumbnail asked for beside it.
  // Wait for the deferred display-size reduction so the src is final.
  await page.waitForFunction(
    () =>
      window.packTests.resourceStats().running === 0 &&
      window.packTests.resourceStats().reducing === 0
  );
  const firstStaticSrc = await page.locator('#root img').first().getAttribute('src');
  const thumbnails = requests.filter(({ url }) => new URL(url).searchParams.get('width')).length;
  assert.equal(requests.length - thumbnails, 1);
  assert.ok(thumbnails <= (took < 1000 ? 0 : 1), `${thumbnails} thumbnails after ${took} ms`);
  const loaded = requests.length;
  await page.evaluate(() => window.scrollTo(0, 15000));
  await page.waitForTimeout(100);
  assert.equal(
    await page.locator('#root > div > div:first-child img').getAttribute('src'),
    firstStaticSrc,
    'scrolling discarded a ready static image'
  );
  await run('setting', 'mediaAutoLoad', 'never');
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForFunction(() => document.querySelectorAll('img').length > 0);
  assert.equal(
    requests.length,
    loaded,
    'cached media should remain available with auto-load disabled'
  );
  await run('reset');
  requests = [];
  await run('mountSticker', undefined, false);
  await page.getByRole('button', { name: 'View', exact: true }).waitFor();
  assert.equal(requests.length, 0);
  await page.getByRole('button', { name: 'View', exact: true }).click();
  await page.locator('img:not([data-pack-poster])').waitFor();
  assert.ok(requests.length > 0);
  await run('reset');
  requests = [];
  animatedResponses = true;
  const animatedInfo = { is_animated: true, size: animation.length, w: 768, h: 512 };
  assert.equal(await run('resolve', { animate: false, info: animatedInfo }), undefined);
  assert.equal(requests.length, 1, 'static policy must not download a known animated original');
  assert.ok(await run('resolve', { animate: true, manual: true, info: animatedInfo }));
  await run('reset');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.mouse.move(900, 700);
  await run('setting', 'mediaAutoLoad', 'always');
  await run('mountMedia');
  await page.getByRole('button', { name: 'Load smile' }).waitFor();
  assert.equal(
    await page.locator('img:not([data-pack-poster])').count(),
    0,
    'reduced-motion renderer started animation'
  );
  await page.locator('#root span[data-mxc]').first().hover();
  await page.locator('img:not([data-pack-poster])').waitFor();
  animatedResponses = false;
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // The pictures of a picker the user opened are asked for whatever the
  // auto-load setting says: nothing there could load them otherwise.
  await run('reset');
  requests = [];
  await run('setting', 'mediaAutoLoad', 'never');
  await run('mountDrawer', 40);
  await page
    .waitForFunction(() => document.querySelectorAll('[data-drawer] button img').length > 20, {
      timeout: 10_000,
    })
    .catch(() => undefined);
  assert.ok(
    (await page.locator('[data-drawer] button img').count()) > 20,
    'the picker showed placeholders with auto-load disabled'
  );
  await run('setting', 'mediaAutoLoad', 'always');

  // A refusal is not final: the homeserver may have the picture a moment
  // later, and the placeholder gives way to it without a restart.
  for (const status of [404, 403, 401]) {
    await run('reset');
    requests = [];
    refuseAll = status;
    await run('mountDrawer', 10);
    for (let i = 0; i < 100 && requests.length < 10; i += 1) await page.waitForTimeout(50);
    assert.ok(requests.length >= 10);
    await page.waitForTimeout(300);
    assert.equal(await page.locator('[data-drawer] button img').count(), 0);
    refuseAll = 0;
    await page
      .waitForFunction(
        () =>
          new Set(
            Array.from(document.querySelectorAll('[data-drawer] button img')).map((img) =>
              img.closest('button').getAttribute('data-emoji-data')
            )
          ).size === 10,
        { timeout: 15_000 }
      )
      .catch(() => undefined);
    assert.ok(
      (await page.locator('[data-drawer] button:has(img)').count()) === 10,
      `pictures refused once with ${status} stayed placeholders`
    );
  }

  // A picture that comes while its button is pressed does not take the press.
  await run('reset');
  const picture = holdRequests();
  held = picture.pending;
  await run('mountDrawer', 1);
  const tile = page.locator('[data-drawer] button').first();
  await tile.evaluate((button) => {
    button.addEventListener('click', () => button.setAttribute('data-clicked', 'true'));
  });
  const { x, y, width, height } = await tile.boundingBox();
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  assert.equal(await tile.locator('img').count(), 0, 'the picture came before the press');
  picture.release();
  held = undefined;
  await tile.locator('img').first().waitFor();
  await page.mouse.up();
  assert.equal(await tile.getAttribute('data-clicked'), 'true', 'the press was lost');

  // In the apps, with auto-load disabled, a sticker in a message shows what the
  // backend keeps on this device, and asks for nothing else.
  await page.evaluate(() => {
    Object.assign(window, {
      __TAURI_INTERNALS__: { convertFileSrc: () => `${window.location.origin}/__media/` },
    });
  });
  await run('setting', 'mediaAutoLoad', 'never');
  await run('reset');
  requests = [];
  refuseAll = 404;
  await run('mountSticker', undefined, false);
  for (let i = 0; i < 100 && !requests.length; i += 1) await page.waitForTimeout(50);
  await page.waitForTimeout(1500);
  assert.equal(await page.locator('#root img').count(), 0);
  const askedKept = requests.length;
  assert.ok(askedKept > 0, 'the backend was not asked for what it keeps');
  assert.ok(askedKept <= 2, 'asked again and again for what is not kept');
  refuseAll = 0;
  await run('reset');
  await run('mountSticker', undefined, false);
  await page.locator('#root img:not([data-pack-poster])').first().waitFor({ timeout: 10_000 });
  assert.ok(
    requests.every(({ url }) => new URL(url).searchParams.get('kept') === 'true'),
    'auto-load is disabled and the homeserver was asked'
  );
  // A pack's own pictures are asked for as such: they stay when a sticker
  // message that held one is deleted.
  await run('reset');
  requests = [];
  await run('mountDrawer', 10);
  for (let i = 0; i < 100 && requests.length < 10; i += 1) await page.waitForTimeout(50);
  assert.ok(requests.length >= 10);
  requests.forEach(({ url }) => {
    const { searchParams } = new URL(url);
    assert.equal(searchParams.get('pack'), 'true');
    assert.equal(searchParams.get('kept'), null);
  });
  await run('reset');
  await page.evaluate(() => {
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
  });
  await run('setting', 'mediaAutoLoad', 'always');
  await page.setViewportSize({ width: 390, height: 844 });
  await run('reset');
  await run('mountPack');
  assert.ok(await page.getByRole('button', { name: 'Add pictures', exact: true }).isVisible());
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
  console.log(
    JSON.stringify({ passed: true, coldBytes, warmBytes: 0, largePack: 400, responsiveWidth: 390 })
  );
} finally {
  await browser.close();
}
