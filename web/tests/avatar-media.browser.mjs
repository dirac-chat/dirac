import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright-core';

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
const base = process.env.AVATAR_TEST_URL ?? 'http://127.0.0.1:8087';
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
  if (url.pathname.endsWith('/bmp')) {
    await route.fulfill({ contentType: 'image/bmp', body: bmp });
    return;
  }
  if (url.pathname.endsWith('/svg')) {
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
  await run('load', 'mxc://server/svg', { original: true });
  await run('load', 'mxc://server/svg', { animated: false });
  const deniedBefore = requests.length;
  await assert.rejects(run('load', 'mxc://server/denied'));
  assert.equal(
    requests.length,
    deniedBefore + 1,
    'authentication errors never try an anonymous/static bypass'
  );
  await assert.rejects(run('load', 'mxc://server/oversize'));
  await assert.rejects(run('load', 'mxc://server/animated', { animated: false }));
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
  await page.waitForFunction(() => document.querySelectorAll('img').length > 2);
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
  let chooser = page.waitForEvent('filechooser');
  await page.getByText('Select avatar', { exact: true }).click();
  await (
    await chooser
  ).setFiles(
    new URL('./fixtures/pack-media/graphic.png', import.meta.url).pathname.replace(/^\/(\w:)/, '$1')
  );
  await page.waitForFunction(() => document.getElementById('result')?.textContent);
  assert.equal((await run('uploads')).length, 1);
  await run('failUpload', true);
  chooser = page.waitForEvent('filechooser');
  await page.getByText('Select avatar', { exact: true }).click();
  await (
    await chooser
  ).setFiles(
    new URL('./fixtures/pack-media/small.png', import.meta.url).pathname.replace(/^\/(\w:)/, '$1')
  );
  await page.getByRole('button', { name: 'Retry', exact: true }).waitFor();
  await run('failUpload', false);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await page.waitForFunction(() => window.avatarTests.uploads().length === 2);
  assert.equal(await run('preparationAbort'), true);
  await run('settings', false);
  chooser = page.waitForEvent('filechooser');
  await page.getByText('Select avatar', { exact: true }).click();
  await (
    await chooser
  ).setFiles(
    new URL('./fixtures/pack-media/photo.jpg', import.meta.url).pathname.replace(/^\/(\w:)/, '$1')
  );
  await page.waitForFunction(() => window.avatarTests.uploads().length === 3);
  assert.equal(
    (await run('uploads'))[2].size,
    (await readFile(new URL('./fixtures/pack-media/photo.jpg', import.meta.url))).length
  );
  await run('profiles');
  await page.waitForFunction(() => window.avatarTests.profileRequests() === 1);
  await run('profileUpdate', '@one:test', { displayName: 'New name' });
  await run('profileResolve', { displayname: 'Old name', avatar_url: 'mxc://server/stale' });
  await page.waitForTimeout(100);
  assert.match(await page.locator('[data-profile]').first().textContent(), /New name/);
  await run('profiles', '@two:test');
  await page.waitForFunction(() => window.avatarTests.profileRequests() === 2);
  assert.doesNotMatch(await page.locator('[data-profile]').first().textContent(), /New name/);
  await run('profiles', '@closed:test');
  await page.waitForFunction(() => window.avatarTests.profileRequests() === 3);
  await run('profileResolve', { displayname: 'Old', avatar_url: 'mxc://server/old' });
  await page.waitForFunction(() =>
    document.querySelector('[data-profile]')?.textContent.startsWith('Old|')
  );
  await run('unmount');
  await page.waitForTimeout(50);
  await run('sdkUpdate', '@closed:test', 'New', 'mxc://server/new');
  await run('profiles', '@closed:test');
  await page.waitForFunction(
    () => document.querySelector('[data-profile]')?.textContent === 'New|mxc://server/new'
  );
  assert.equal(await run('profileRequests'), 3, 'SDK updates remain subscribed between mounts');
  const clearingPeer = await context.newPage();
  await clearingPeer.goto(`${base}/tests/avatar-media.html`);
  await clearingPeer.waitForFunction(() => window.avatarTests);
  await clearingPeer.evaluate(() => window.avatarTests.cacheClear());
  await page.waitForFunction(() => window.avatarTests.stats().entries === 0);
  await run('load', 'mxc://server/after-clear');
  assert.ok((await run('stats')).entries > 0, 'peer cache clear preserves authenticated loading');
  await clearingPeer.close();
  const icon = await run('icon');
  assert.ok(icon.url.startsWith('blob:') && icon.size > 0);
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
