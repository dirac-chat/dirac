import './support/ownHosts.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright-core';
import { movingGif } from './support/movingPictures.mjs';
import { takeCut } from './support/takeCut.mjs';

// A bundled engine by name, or an installed browser by channel. The profile is
// a fresh one on disk: a browser's own throwaway context is a private session,
// in which WebKit keeps no files in IndexedDB, so nothing would last a reload.
const engines = { chromium, firefox, webkit };
const browserName = process.env.AVATAR_TEST_BROWSER ?? 'msedge';
const profile = await mkdtemp(join(tmpdir(), 'avatar-media-'));
const context = await (engines[browserName] ?? chromium).launchPersistentContext(profile, {
  ...(engines[browserName] ? {} : { channel: browserName }),
  headless: true,
  viewport: { width: 1000, height: 800 },
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const graphic = await readFile(new URL('./fixtures/pack-media/small.png', import.meta.url));
const animation = await readFile(new URL('./fixtures/pack-media/animation.gif', import.meta.url));
const largeMoving = movingGif({
  width: 90,
  height: 90,
  colors: [
    [230, 30, 30],
    [30, 40, 230],
  ],
  padding: 3 * 1024 * 1024,
});
const base = process.env.AVATAR_TEST_URL ?? 'http://127.0.0.1:8087';
// One red pixel.
const bmp = Buffer.alloc(58);
bmp.write('BM');
bmp.writeUInt32LE(58, 2);
bmp.writeUInt32LE(54, 10);
bmp.writeUInt32LE(40, 14);
bmp.writeInt32LE(1, 18);
bmp.writeInt32LE(1, 22);
bmp.writeUInt16LE(1, 26);
bmp.writeUInt16LE(24, 28);
bmp[56] = 255;
let requests = [];
await context.route('**/_matrix/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  requests.push({ url: request.url(), auth: request.headers().authorization });
  if (url.pathname.endsWith('/slow')) await new Promise((resolve) => setTimeout(resolve, 500));
  if (url.pathname.endsWith('/very-slow-red')) {
    await new Promise((resolve) => setTimeout(resolve, 2_500));
  }
  // One red pixel.
  if (url.pathname.endsWith('/bmp') || url.pathname.endsWith('red')) {
    await route.fulfill({ contentType: 'image/bmp', body: bmp });
    return;
  }
  if (url.pathname.endsWith('svg')) {
    await route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="red" /></svg>',
    });
    return;
  }
  if (url.pathname.endsWith('/denied')) {
    await route.fulfill({ status: 401, body: 'Expired' });
    return;
  }
  if (url.pathname.endsWith('/oversize')) {
    await route.fulfill({ contentType: 'image/png', body: Buffer.alloc(2 * 1024 * 1024 + 1) });
    return;
  }
  if (url.pathname.endsWith('/large-moving')) {
    await route.fulfill({ contentType: 'image/gif', body: largeMoving });
    return;
  }
  if (url.pathname.endsWith('/animated')) {
    await route.fulfill({ contentType: 'image/gif', body: animation });
    return;
  }
  if (url.pathname.endsWith('/corrupt-network') && url.searchParams.get('animated') === 'true') {
    await route.fulfill({ contentType: 'image/png', body: 'broken' });
    return;
  }
  if (
    url.pathname.endsWith('/failed') ||
    (url.pathname.endsWith('/static') && url.searchParams.get('animated') === 'true')
  )
    await route.fulfill({ status: 404, body: 'No thumbnail' });
  else await route.fulfill({ contentType: 'image/png', body: graphic });
});
const run = (method, ...args) =>
  page.evaluate(({ method, args }) => window.avatarTests[method](...args), { method, args });
const ready = async () => {
  await page.goto(`${base}/tests/avatar-media.html`);
  await page.waitForFunction(() => window.avatarTests);
};
try {
  await ready();
  await run('reset');
  requests = [];
  await run('concurrent');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].auth, 'Bearer avatar-test-token');
  await run('memoryClear');
  await run('concurrent');
  assert.equal(requests.length, 1);
  assert.equal((await run('stats')).entries, 1);
  await ready();
  await run('concurrent');
  assert.equal(requests.length, 1, 'reload should reuse persistent preview');
  await run('reset');
  requests = [];
  await run('mount', 400);
  await page.locator('img[alt="avatar"]').first().waitFor();
  await page.waitForTimeout(200);
  assert.equal(requests.length, 1, 'all visible avatars share canonical 64px representation');
  assert.ok(
    (await page.locator('img[alt="avatar"]').count()) < 30,
    'offscreen avatars are not decoded'
  );
  await run('unmount');
  await run('mount');
  await page.locator('img[alt="avatar"]').first().waitFor();
  assert.equal(requests.length, 1);
  await run('unmount');
  await run('corruptDisk');
  await run('load', 'mxc://server/corrupt');
  await run('load', 'mxc://server/static');
  assert.ok(requests.some((r) => r.url.includes('/static?') && r.url.includes('animated=false')));
  const failureCount = requests.length;
  await assert.rejects(run('load', 'mxc://server/failed'));
  await assert.rejects(run('load', 'mxc://server/failed'));
  assert.equal(
    requests.length - failureCount,
    2,
    'shared negative cache prevents repeated candidates'
  );
  assert.equal(
    requests.some((r) => r.url.includes('/download/')),
    false,
    'preview failures do not fetch originals'
  );
  assert.equal(await run('load', 'mxc://server/bmp', { original: true }), bmp.length);
  await run('load', 'mxc://server/bmp', { animated: false });
  // An SVG of someone else's is not drawn, whichever way it is asked for.
  const notDrawn = /Not a picture that can be shown/;
  await assert.rejects(run('load', 'mxc://server/svg', { original: true }), notDrawn);
  await assert.rejects(run('load', 'mxc://server/svg', { animated: false }), notDrawn);
  const deniedBefore = requests.length;
  await assert.rejects(run('load', 'mxc://server/denied'));
  assert.equal(
    requests.length,
    deniedBefore + 1,
    'authentication errors never try an anonymous/static bypass'
  );
  await assert.rejects(run('load', 'mxc://server/oversize'));
  // Some homeservers send the file itself for a preview, also when a still one
  // is asked for: its first frame stands for the picture then.
  const frame = await run('load', 'mxc://server/animated', { animated: false });
  assert.ok(frame > 0 && frame < animation.length, `the first frame has ${frame} bytes`);
  const before = requests.length;
  const large = await run('load', 'mxc://server/large-moving');
  assert.ok(large > 0 && large < 100_000, `the first frame has ${large} bytes`);
  assert.equal(requests.length - before, 1, 'one request');
  await run('load', 'mxc://server/corrupt-network');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await run('mount', 1, 'mxc://server/reduced');
  await page.locator('img[alt="avatar"]').waitFor();
  assert.ok(requests.find((r) => r.url.includes('/reduced?'))?.url.includes('animated=false'));
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await run('localPreview');
  await page.locator('img[alt="local"]').waitFor();
  assert.ok((await page.locator('img[alt="local"]').getAttribute('src')).startsWith('blob:'));
  await run('unmount');
  await run('seed');
  assert.equal(
    requests.some((r) => r.url.includes('/seed')),
    false,
    'uploaded source seeds local previews'
  );
  await run('hero');
  await page.locator('img').first().waitFor();
  assert.equal(
    requests.some((r) => r.url.includes('/download/server/hero')),
    false
  );
  await page.locator('button').first().click();
  await page.waitForFunction(() => document.querySelectorAll('img').length > 1);
  await page.waitForTimeout(200);
  assert.equal(requests.filter((r) => r.url.includes('/download/server/hero')).length, 1);
  await run('unmount');
  for (const name of [
    'graphic.png',
    'photo.jpg',
    'animation.gif',
    'animation.png',
    'animation.webp',
    'rotated.jpg',
  ]) {
    const input = await run('prepare', name, false);
    assert.equal(input.size, input.original);
    const optimized = await run('prepare', name, true);
    assert.ok(optimized.size <= optimized.original);
    assert.equal(optimized.thumbnail, false);
    console.log(name, optimized);
  }
  await run('upload');
  const choosePicture = async (name) => {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Change the picture of Me' }).click();
    const { pathname } = new URL(`./fixtures/pack-media/${name}`, import.meta.url);
    await (await chooser).setFiles(pathname.replace(/^\/(\w:)/, '$1'));
    await takeCut(page);
  };
  const saved = (url) =>
    page.waitForFunction((want) => document.getElementById('result')?.textContent === want, url);
  await choosePicture('graphic.png');
  await saved('mxc://server/upload-0');
  await run('failUpload', true);
  await choosePicture('small.png');
  const again = page.getByRole('button', { name: 'Try again', exact: true });
  await again.waitFor();
  await run('failUpload', false);
  await again.click();
  await saved('mxc://server/upload-1');
  assert.equal((await run('uploads')).length, 2);
  assert.equal(await run('preparationAbort'), true);
  const clearingPeer = await context.newPage();
  await clearingPeer.goto(`${base}/tests/avatar-media.html`);
  await clearingPeer.waitForFunction(() => window.avatarTests);
  await clearingPeer.evaluate(() => window.avatarTests.cacheClear());
  await page.waitForFunction(() => window.avatarTests.stats().entries === 0);
  await run('load', 'mxc://server/after-clear');
  assert.ok((await run('stats')).entries > 0, 'peer cache clear preserves authenticated loading');
  await clearingPeer.close();
  // A notification shows the room's picture: one that has to be fetched at
  // once, one that takes longer after the initial, which also stands for a
  // picture that cannot be had.
  const red = [255, 0, 0, 255];
  const cold = await run('notificationPicture', 'mxc://server/red');
  assert.deepEqual([cold.size, cold.now, cold.later], [[128, 128], red, undefined]);
  const none = await run('notificationPicture');
  assert.notDeepEqual(none.now, red);
  assert.equal(none.now[3], 255);
  const failed = await run('notificationPicture', 'mxc://server/denied');
  assert.deepEqual(failed.now, none.now);
  const drawing = await run('notificationPicture', 'mxc://server/svg');
  assert.deepEqual(drawing.now, none.now);
  const late = await run('notificationPicture', 'mxc://server/very-slow-red');
  assert.ok(late.waited < 2_000, `the notification waited ${late.waited} ms`);
  assert.deepEqual([late.now, late.later], [none.now, red]);
  const peer = await context.newPage();
  await peer.goto(`${base}/tests/avatar-media.html`);
  await peer.waitForFunction(() => window.avatarTests);
  await peer.evaluate(() => window.avatarTests.load('mxc://server/peer'));
  const pending = run('load', 'mxc://server/slow').catch(() => 'cancelled');
  await page.waitForTimeout(100);
  await run('logout');
  assert.equal(await pending, 'cancelled');
  assert.equal((await run('stats')).entries, 0);
  await peer.waitForFunction(() => window.avatarTests.stats().entries === 0);
  await assert.rejects(peer.evaluate(() => window.avatarTests.load('mxc://server/peer')));
  await peer.close();
  assert.deepEqual(errors, []);
  console.log('Avatar browser regressions passed');
} finally {
  await context.close();
  await rm(profile, { recursive: true, force: true });
}
