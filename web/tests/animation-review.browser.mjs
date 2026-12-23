import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { eventually } from './support/homeserver.mjs';

const fixture = (name) => readFile(new URL(`./fixtures/pack-media/${name}`, import.meta.url));
const [webp, avif, huge, still] = await Promise.all([
  fixture('opaque-animation.webp'),
  fixture('animation.avif'),
  fixture('huge-animation.webp'),
  fixture('small.png'),
]);
const browser = await openHarnessBrowser(process.env.PACK_TEST_BROWSER ?? 'msedge');
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  let original = webp;
  let mime = 'image/webp';
  let oversizedHeader = false;
  let requests = [];
  await page.route('**/__media/**', (route) => {
    const thumbnail = !!new URL(route.request().url()).searchParams.get('width');
    requests.push(thumbnail ? 'thumbnail' : 'original');
    return route.fulfill({
      contentType: thumbnail ? 'image/png' : mime,
      body: thumbnail ? still : original,
      headers: !thumbnail && oversizedHeader ? { 'Content-Length': String(3 * 1024 * 1024) } : {},
    });
  });
  await page.goto(`${process.env.PACK_TEST_URL ?? 'http://127.0.0.1:8082'}/tests/pack-media.html`);
  await page.waitForFunction(() => window.packTests);
  let transferRequests = 0;
  await page.route('**/__audit_transfer', (route) => {
    transferRequests += 1;
    return route.fulfill({ contentType: 'image/webp', body: webp });
  });
  const concurrent = await page.evaluate(async () => {
    const { transferPackMedia } = window.packTests;
    const key = 'audit-simultaneous-bounded-full';
    const url = `${location.origin}/__audit_transfer`;
    const results = await Promise.allSettled([
      transferPackMedia(key, url, undefined, true, undefined, 32, true),
      transferPackMedia(key, url, undefined, true, undefined, Infinity, false),
    ]);
    return results.map((result) =>
      result.status === 'fulfilled'
        ? { size: result.value.size }
        : { error: result.reason.constructor.name }
    );
  });
  assert.deepEqual(concurrent, [{ error: 'PackMediaTooLargeError' }, { size: webp.length }]);
  assert.equal(transferRequests, 2, 'bounded probe affected the concurrent manual preview');
  const run = (method, ...args) =>
    page.evaluate(({ method, args }) => window.packTests[method](...args), { method, args });
  const image = page.locator('#root img:not([data-pack-poster])');
  const reset = async () => {
    await page.mouse.move(900, 700);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await run('reset');
    await run('setting', 'mediaAutoLoad', 'always');
    requests = [];
  };
  const loaded = async () => {
    await image.waitFor();
    await page.waitForFunction(() => {
      const img = document.querySelector('#root img:not([data-pack-poster])');
      return img?.complete && img.naturalWidth && getComputedStyle(img).opacity === '1';
    });
  };
  const frames = async (expectAnimated = false) => {
    await loaded();
    const values = new Set();
    for (let i = 0; i < 8; i += 1) {
      values.add((await image.screenshot()).toString('base64'));
      if (expectAnimated && values.size > 1) return values.size;
      await page.waitForTimeout(55);
    }
    return values.size;
  };
  const animatedReady = () =>
    // `waitForFunction` takes the promise of an async condition for a yes.
    eventually(() =>
      page.evaluate(async () => {
        const img = document.querySelector('#root img:not([data-pack-poster])');
        if (!img?.complete) return false;
        const type = (await (await fetch(img.src)).blob()).type;
        return type === 'image/webp' || type === 'image/avif';
      })
    );

  await reset();
  await run('mountReaction');
  await animatedReady();
  assert.ok((await frames(true)) > 1, 'uninstalled reaction pack stayed static');
  // Unknown animation: one bounded original request settles picture and playback.
  assert.deepEqual(requests, ['original']);
  await run('mountReaction');
  assert.ok((await frames(true)) > 1);
  assert.equal(requests.length, 1, 'warm reaction repeated downloads');

  await reset();
  await run('setting', 'mediaAutoLoad', 'never');
  await run('mountReaction');
  await page.locator('#root span[data-mxc]').hover();
  await page.waitForTimeout(100);
  assert.equal(requests.length, 0, 'hover bypassed data saving');

  await reset();
  oversizedHeader = true;
  await run('mountReaction');
  await page.waitForFunction(
    () => window.packTests.resourceStats().running === 0 && document.querySelector('#root img')
  );
  assert.equal(await frames(), 1, 'oversized unknown original auto-played');
  // The bounded original probe fails on size; the still thumbnail is the fallback.
  assert.deepEqual(requests, ['original', 'thumbnail']);
  // A bounded probe failure must not poison the explicit preview transfer.
  oversizedHeader = false;
  await image.hover();
  await animatedReady();
  assert.ok((await frames(true)) > 1, 'hover did not retry beyond the automatic byte budget');
  assert.equal(requests.filter((r) => r === 'original').length, 2);

  await reset();
  original = avif;
  mime = 'image/avif';
  await run('mountMedia', 1, false, { mimetype: mime, size: avif.length, w: 128, h: 128 });
  await animatedReady();
  assert.ok((await frames(true)) > 1, 'animated AVIF was flattened');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForTimeout(100);
  assert.equal(await frames(), 1, 'AVIF ignored reduced motion');

  await reset();
  original = huge;
  mime = 'image/webp';
  await run('mountMedia', 1, false, {
    mimetype: mime,
    is_animated: true,
    size: huge.length,
    w: 4096,
    h: 4096,
  });
  assert.equal(await frames(), 1, 'huge animation auto-played');
  assert.deepEqual(requests, ['thumbnail'], 'huge original loaded automatically despite metadata');
  await image.hover();
  await animatedReady();
  assert.ok((await frames(true)) > 1, 'explicit huge preview was unavailable');
  assert.ok(
    (await run('resourceStats')).decodedFrameBytes >= 4096 * 4096 * 4,
    'decoded animation memory was undercounted'
  );
  await page.mouse.move(900, 700);
  await page.waitForTimeout(100);
  assert.equal(await frames(), 1, 'huge cached animation continued after preview ended');

  await reset();
  await run('mountReaction');
  assert.equal(await frames(), 1, 'unknown huge original auto-played');
  await image.hover();
  await animatedReady();
  assert.ok((await frames(true)) > 1, 'unknown huge original could not be explicitly previewed');

  await reset();
  original = webp;
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await run('mountReaction');
  await loaded();
  await image.dispatchEvent('contextmenu');
  assert.equal(
    await page.locator('#root button').getAttribute('data-context-opened'),
    'true',
    'reduced-motion emoji stole the reaction viewer context action'
  );
  assert.deepEqual(errors, []);
  console.log(
    'Animation audit: unknown reaction metadata, bounded probes, AVIF, huge dimensions and reaction context passed.'
  );
} finally {
  await browser.close();
}
