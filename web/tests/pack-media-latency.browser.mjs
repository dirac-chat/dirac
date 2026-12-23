// Start Vite on 8089, then npm run test:pack-media:latency.
// Fresh Chromium profiles, real IndexedDB/decoding, local generated artwork.
import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { answerPictures } from './support/answeredPictures.mjs';
import { eventually } from './support/homeserver.mjs';

const base = process.env.PACK_TEST_URL ?? 'http://127.0.0.1:8089';
const browser = await chromium.launch({
  channel: process.env.PACK_TEST_BROWSER ?? 'msedge',
  headless: true,
});
const png = await readFile(new URL('./fixtures/pack-media/small.png', import.meta.url));
const fixtures = Object.fromEntries(
  await Promise.all(
    ['gif', 'webp', 'png'].map(async (ext) => [
      ext,
      await readFile(new URL('./fixtures/pack-media/animation.' + ext, import.meta.url)),
    ])
  )
);
await mkdir(new URL('../tmp/pack-media/', import.meta.url), { recursive: true });
const errors = [];
const ready = async (page) => {
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(base + '/tests/pack-media.html');
  await page.waitForFunction(() => window.packTests);
};
try {
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    await ready(page);
    const loading = await page.evaluate(async () => {
      const { load, memory, disk } = window.packTests.modules;
      const png = await (await fetch('/tests/fixtures/pack-media/small.png')).blob();
      const gif = await (await fetch('/tests/fixtures/pack-media/animation.gif')).blob();
      // Plays the client for the media code, which uses these two of it.
      const mx = /** @type {any} */ ({
        getAccessToken: () => 'fixture',
        mxcUrlToHttp: (mxc, width) =>
          location.origin + '/__latency/' + mxc.slice(6) + '?width=' + (width ?? ''),
      });
      const opts = {
        size: 64,
        animate: true,
        authentication: true,
        persist: true,
        allowNetwork: true,
        manual: false,
      };
      const small = { ...opts, info: { size: png.size, w: 16, h: 16, is_animated: false } };
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const check = (value, message) => {
        if (!value) throw new Error(message);
      };
      const originalFetch = window.fetch;
      let requests = 0;
      /** @type {(url: string, init?: RequestInit) => Promise<Response>} */
      let respond = async () => {
        await wait(10);
        return new Response(png);
      };
      window.fetch = (url, init) => {
        if (String(url).includes('/__latency/')) {
          requests += 1;
          return respond(String(url), init);
        }
        return originalFetch(url, init);
      };
      let gets = 0;
      let scans = 0;
      let decodes = 0;
      const oldGet = IDBObjectStore.prototype.get;
      const oldCursor = IDBObjectStore.prototype.openCursor;
      const oldIndexCursor = IDBIndex.prototype.openCursor;
      const oldDecode = HTMLImageElement.prototype.decode;
      IDBObjectStore.prototype.get = function (...args) {
        if (this.name === 'media') gets += 1;
        return oldGet.apply(this, args);
      };
      IDBObjectStore.prototype.openCursor = function (...args) {
        if (this.name === 'media') scans += 1;
        return oldCursor.apply(this, args);
      };
      IDBIndex.prototype.openCursor = function (...args) {
        if (this.objectStore.name === 'media') scans += 1;
        return oldIndexCursor.apply(this, args);
      };
      HTMLImageElement.prototype.decode = function (...args) {
        decodes += 1;
        return oldDecode.apply(this, args);
      };
      const reset = async () => {
        memory.clearMediaCache();
        await disk.clearPackMediaStore();
        requests = 0;
        gets = 0;
        scans = 0;
        decodes = 0;
      };
      await reset();
      await disk.putPackMedia('mxc://warm/item', png);
      gets = 0;
      decodes = 0;
      const failures = [];
      const warmResults = await Promise.all(
        Array.from({ length: 12 }, () =>
          load(mx, 'mxc://warm/item', { ...small, onFailure: (e) => failures.push(String(e)) })
        )
      );
      check(
        gets <= 2 && decodes === 1,
        'disk hits must share read and validation: ' + gets + '/' + decodes
      );
      check(
        memory.getMediaCacheStats('pack').entries === 1,
        'disk hit not promoted: ' +
          JSON.stringify(memory.getMediaCacheStats('pack')) +
          ' requests=' +
          requests +
          ' failures=' +
          JSON.stringify(failures) +
          ' results=' +
          warmResults.map(Boolean)
      );
      gets = 0;
      decodes = 0;
      await Promise.all(Array.from({ length: 12 }, () => load(mx, 'mxc://warm/item', small)));
      check(gets === 0 && decodes === 0 && requests === 0, 'warm memory repeated work');
      {
        // A picture found on disk is not fetched again while it is checked:
        // the network's wait covers the read, not a decoder kept busy by a
        // drawer of pictures opening at once.
        await reset();
        await disk.putPackMedia('mxc://slow-check/item', png);
        const counted = HTMLImageElement.prototype.decode;
        HTMLImageElement.prototype.decode = function (...args) {
          return wait(250).then(() => counted.apply(this, args));
        };
        const shown = await load(mx, 'mxc://slow-check/item', small);
        HTMLImageElement.prototype.decode = counted;
        check(
          shown && requests === 0,
          'a picture on disk checked slowly was fetched again: ' + requests
        );
      }
      {
        // Adversarial regression: a cache-only consumer must receive a slow disk
        // hit without needing another scroll or mount to publish it.
        await reset();
        await disk.putPackMedia('mxc://cache-only/slow', png);
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open('dirac-pack-media', 2);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const hold = db.transaction(['media', 'metadata', 'accounting'], 'readwrite');
        const holdUntil = performance.now() + 350;
        const keepAlive = () => {
          if (performance.now() < holdUntil)
            hold.objectStore('media').get('hold').onsuccess = keepAlive;
        };
        hold.oncomplete = () => db.close();
        keepAlive();
        let published = 0;
        check(
          await load(mx, 'mxc://cache-only/slow', {
            ...small,
            allowNetwork: false,
            onPreview: () => {
              published += 1;
            },
          }),
          'slow cache-only hit left the mounted consumer stuck'
        );
        check(published > 0 && requests === 0, 'cache-only result was not published locally');

        // Adversarial regression: a transient memory-only consumer can be followed
        // by a persistent consumer. Promotion writes once, without refetching.
        await reset();
        let writes = 0;
        let rejectWrite = false;
        const oldPut = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
          if (this.name === 'media') {
            writes += 1;
            if (rejectWrite) {
              const request = oldPut.apply(this, args);
              queueMicrotask(() => this.transaction.abort());
              return request;
            }
          }
          return oldPut.apply(this, args);
        };
        check(await load(mx, 'mxc://promotion/item', { ...small, persist: false }), 'initial load');
        await Promise.all(
          Array.from({ length: 12 }, () => load(mx, 'mxc://promotion/item', small))
        );
        await wait(150);
        check(
          await disk.getPackMedia('mxc://promotion/item'),
          'eligible memory hit was not persisted'
        );
        await load(mx, 'mxc://promotion/item', small);
        await wait(100);
        check(
          writes === 1 && requests === 1,
          'persistence promotion repeated disk or network work'
        );
        rejectWrite = true;
        await load(mx, 'mxc://promotion/retry', small);
        await wait(150);
        check(
          !(await disk.getPackMedia('mxc://promotion/retry')),
          'failed write unexpectedly persisted'
        );
        rejectWrite = false;
        await load(mx, 'mxc://promotion/retry', small);
        await wait(150);
        check(
          await disk.getPackMedia('mxc://promotion/retry'),
          'failed persistence was never retried'
        );
        check(requests === 2, 'retrying persistence refetched memory content');
        IDBObjectStore.prototype.put = oldPut;

        // Adversarial regression: releasing the last demand and immediately
        // remounting during cancellation is not an error or a retryable failure.
        await reset();
        const resource = window.packTests.modules.resource;
        const requestTimes = [];
        const startRemount = performance.now();
        respond = (url, init) =>
          new Promise((resolve, reject) => {
            requestTimes.push(performance.now() - startRemount);
            const timer = setTimeout(() => resolve(new Response(png)), 150);
            init.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new DOMException('Canceled', 'AbortError'));
            });
          });
        const key = resource.packResourceKey(mx, 'mxc://remount/item', 64, true);
        const demand = {
          mx,
          mxc: 'mxc://remount/item',
          near: true,
          visible: true,
          options: { ...small, persist: false },
        };
        const unsubscribe = resource.subscribePackResource(key, () => {});
        let release = resource.demandPackResource(key, Symbol(), demand);
        await wait(30);
        release();
        release = resource.demandPackResource(key, Symbol(), demand);
        await wait(350);
        const remounted = resource.getPackResource(key);
        check(remounted.src && !remounted.error, 'cancellation delayed or errored the remount');
        check(requestTimes.length === 2 && requestTimes[1] < 250, 'cancellation imposed backoff');
        release();
        unsubscribe();
        respond = async () => {
          await wait(10);
          return new Response(png);
        };
        console.log(
          'Adversarial regressions: cache-only, persistence promotion/retry, immediate remount passed'
        );
      }
      await reset();
      const mixed = await Promise.all([
        load(mx, 'mxc://mixed/item', { ...small, allowNetwork: false }),
        load(mx, 'mxc://mixed/item', small),
      ]);
      check(
        !mixed[0] && mixed[1] && requests === 1,
        'cache-only caller affected eligible network load'
      );
      await reset();
      const a = new AbortController();
      const b = new AbortController();
      respond = async (url, init) => {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 100);
          init.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new DOMException('aborted', 'AbortError'));
          });
        });
        return new Response(png);
      };
      const shared = [
        load(mx, 'mxc://shared/item', { ...small, persist: false, signal: a.signal }),
        load(mx, 'mxc://shared/item', { ...small, persist: false, signal: b.signal }),
      ];
      await wait(20);
      a.abort();
      const both = await Promise.all(shared);
      check(!both[0] && both[1] && requests === 1, 'cancelling one consumer broke shared transfer');
      await reset();
      await disk.putPackMedia('mxc://cached/original', png);
      respond = () => {
        throw new Error('cached original must precede network');
      };
      check(await load(mx, 'mxc://cached/original', opts), 'cached original unavailable');
      check(requests === 0, 'preferred network candidate hid cached original');
      await reset();
      await disk.putPackMedia('mxc://late/original', png);
      const normalTransaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = normalTransaction.apply(this, args);
        if (this.name === 'dirac-pack-media' && args[1] === 'readonly') {
          const until = performance.now() + 250;
          const spin = () => {
            if (performance.now() < until)
              tx.objectStore('accounting').get('bytes').onsuccess = spin;
          };
          spin();
        }
        return tx;
      };
      let lateAborted = false;
      respond = async (url, init) =>
        new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            lateAborted = true;
            reject(new DOMException('aborted', 'AbortError'));
          });
        });
      const lateStart = performance.now();
      check(
        await load(mx, 'mxc://late/original', opts),
        'late disk result lost to pending network'
      );
      check(
        performance.now() - lateStart < 1500 && lateAborted,
        'late cache did not cancel unnecessary network'
      );
      IDBDatabase.prototype.transaction = normalTransaction;
      await reset();
      /** @type {(value?: unknown) => void} */
      let release;
      let previews = 0;
      let settled = false;
      respond = async (url) => {
        if (url.includes('/animated/item?width=') && !new URL(url).searchParams.get('width')) {
          await new Promise((resolve) => {
            release = resolve;
          });
          return new Response(gif);
        }
        return new Response(png);
      };
      const animation = load(mx, 'mxc://animated/item', {
        ...opts,
        persist: false,
        info: {
          is_animated: true,
          size: 100000,
          thumbnail_url: 'mxc://animated/preview',
          thumbnail_info: { w: 128, h: 128 },
        },
        onPreview: () => {
          previews += 1;
        },
      }).then(() => {
        settled = true;
      });
      while (!release) await wait(5);
      check(previews > 0 && !settled, 'still preview withheld during animation download');
      release();
      await animation;
      await reset();
      respond = async () => {
        await wait(10);
        return new Response(png);
      };
      await Promise.all(
        Array.from({ length: 1000 }, (_, i) => disk.putPackMedia('mxc://seed/' + i, png))
      );
      scans = 0;
      const start = performance.now();
      const times = await Promise.all(
        Array.from({ length: 32 }, async (_, i) => {
          await load(mx, 'mxc://cold/' + i, small);
          return performance.now() - start;
        })
      );
      await disk.putPackMedia('mxc://flush/end', png);
      check(scans === 0, 'ordinary writes scanned Blob records');
      const benchmark = {
        firstMs: Math.min(...times),
        lastMs: Math.max(...times),
        fullBlobScans: scans,
      };
      await reset();
      // Hold actual readwrite commits after a network result becomes available.
      const oldTransaction = IDBDatabase.prototype.transaction;
      let held = false;
      let committed = false;
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = oldTransaction.apply(this, args);
        if (this.name === 'dirac-pack-media' && args[1] === 'readwrite' && !held) {
          held = true;
          const end = performance.now() + 350;
          const spin = () => {
            if (performance.now() < end) tx.objectStore('accounting').get('bytes').onsuccess = spin;
          };
          spin();
          tx.addEventListener('complete', () => {
            committed = true;
          });
        }
        return tx;
      };
      const writing = disk.putPackMedia('mxc://write/blocker', png);
      while (!held) await wait(5);
      const displayStart = performance.now();
      check(
        await load(mx, 'mxc://write/image', small),
        'image did not load while persistence was held'
      );
      check(!committed, 'display waited for storage commit');
      const heldWriteMs = performance.now() - displayStart;
      await writing;
      IDBDatabase.prototype.transaction = oldTransaction;
      await reset();
      // Real request deadline, with both headers and body hangs exercised.
      const deadlineResults = [];
      for (const body of [false, true]) {
        respond = async (url, init) => {
          if (!new URL(url).searchParams.get('width')) return new Response(png);
          if (body)
            return new Response(
              new ReadableStream({
                start(controller) {
                  init.signal.addEventListener('abort', () =>
                    controller.error(new DOMException('aborted', 'AbortError'))
                  );
                },
              })
            );
          return new Promise((resolve, reject) =>
            init.signal.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError'))
            )
          );
        };
        const started = performance.now();
        check(
          await load(mx, 'mxc://deadline/' + body, {
            ...opts,
            persist: false,
            // A known-still image keeps the thumbnail first so its deadline is exercised.
            info: { is_animated: false },
          }),
          'timeout did not fall back to original'
        );
        deadlineResults.push(performance.now() - started);
      }
      // Adjudicated review regressions for original-first loading.
      // 1. A hung metadata-less original must not hold the placeholder: the
      //    still thumbnail is fetched after the head start and previewed.
      await reset();
      respond = (url, init) => {
        if (new URL(url).searchParams.get('width')) return Promise.resolve(new Response(png));
        return new Promise((resolve, reject) =>
          init.signal.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          )
        );
      };
      const hung = new AbortController();
      let hungPreviewMs = -1;
      const hungStart = performance.now();
      const hungLoad = load(mx, 'mxc://hung/original', {
        ...opts,
        persist: false,
        signal: hung.signal,
        onPreview: () => {
          if (hungPreviewMs < 0) hungPreviewMs = performance.now() - hungStart;
        },
      });
      while (hungPreviewMs < 0 && performance.now() - hungStart < 4000) await wait(10);
      hung.abort();
      await hungLoad;
      check(
        hungPreviewMs >= 0 && hungPreviewMs < 2500 && requests === 2,
        'hung original blocked the still preview: ' + hungPreviewMs + ' ms, ' + requests
      );
      // 2. A wrong size claim cannot stream an unbounded original on the
      //    critical path; the bounded probe fails over to the thumbnail.
      await reset();
      let lyingOrder = [];
      respond = async (url) => {
        const thumbnail = !!new URL(url).searchParams.get('width');
        lyingOrder.push(thumbnail ? 'thumbnail' : 'original');
        if (thumbnail) return new Response(png);
        return new Response(png, { headers: { 'Content-Length': String(3 * 1024 * 1024) } });
      };
      check(
        (await load(mx, 'mxc://lying/size', { ...opts, persist: false, info: { size: 1000 } })) &&
          lyingOrder.join() === 'original,thumbnail',
        'lying size did not fail over to the thumbnail: ' + lyingOrder.join()
      );
      respond = async () => {
        await wait(10);
        return new Response(png);
      };
      // 3. Unreferenced media persists only under its byte cap.
      await reset();
      await load(mx, 'mxc://limit/small', { ...small, persistLimit: png.size });
      await load(mx, 'mxc://limit/large', { ...small, persistLimit: png.size - 1 });
      await wait(150);
      check(
        (await disk.getPackMedia('mxc://limit/small')) &&
          !(await disk.getPackMedia('mxc://limit/large')),
        'persist limit was not honored'
      );
      // 4. An undersized pack-authored thumbnail is still replaced by the
      //    reduced original, while a display-sized still preview is kept.
      await reset();
      respond = async (url) => {
        if (url.includes('/tiny/preview')) return new Response(png);
        if (new URL(url).searchParams.get('width')) return new Response('', { status: 404 });
        return new Response(
          await (await originalFetch('/tests/fixtures/pack-media/graphic.png')).blob()
        );
      };
      {
        const resource = window.packTests.modules.resource;
        const key = resource.packResourceKey(mx, 'mxc://tiny/item', 64, true);
        const unsubscribe = resource.subscribePackResource(key, () => {});
        const release = resource.demandPackResource(key, Symbol(), {
          mx,
          mxc: 'mxc://tiny/item',
          near: true,
          visible: true,
          options: { ...opts, persist: false, info: { thumbnail_url: 'mxc://tiny/preview' } },
        });
        const started = performance.now();
        let width = 0;
        while (performance.now() - started < 5000) {
          const stats = window.packTests.resourceStats();
          const { src } = resource.getPackResource(key);
          if (src && stats.running === 0 && stats.reducing === 0) {
            const bitmap = await createImageBitmap(await (await fetch(src)).blob());
            width = bitmap.width;
            bitmap.close();
            if (width >= 64) break;
          }
          await wait(20);
        }
        release();
        unsubscribe();
        check(width >= 64, 'undersized authored thumbnail was kept: ' + width);
      }
      respond = async () => {
        await wait(10);
        return new Response(png);
      };
      window.fetch = originalFetch;
      IDBObjectStore.prototype.get = oldGet;
      IDBObjectStore.prototype.openCursor = oldCursor;
      IDBIndex.prototype.openCursor = oldIndexCursor;
      HTMLImageElement.prototype.decode = oldDecode;
      return {
        sharedDiskRead: 1,
        warmRepeatedReads: 0,
        benchmark,
        heldWriteMs,
        deadlineResults,
        progressivePreview: true,
        sharedCancellation: true,
        hungOriginalPreviewMs: hungPreviewMs,
      };
    });
    console.log('Loading:', JSON.stringify(loading));
    await context.close();
  }

  for (const [width, dpr] of [
    [1000, 1],
    [390, 2],
  ]) {
    const context = await browser.newContext({
      viewport: { width, height: 800 },
      deviceScaleFactor: dpr,
    });
    const page = await context.newPage();
    let requests = 0;
    const urls = [];
    // Not by a route: it would leave pictures blank for a frame.
    await answerPictures(
      page,
      png,
      (url) => {
        requests += 1;
        urls.push(url);
      },
      {
        '/gif-': { type: 'image/gif', bytes: fixtures.gif },
        '/webp-': { type: 'image/webp', bytes: fixtures.webp },
        '/apng-': { type: 'image/png', bytes: fixtures.png },
      }
    );
    await ready(page);
    await page.evaluate(() => {
      window.packTests.setting('mediaAutoLoad', 'always');
      window.packTests.mountDrawer();
    });
    await page.waitForSelector('[data-drawer] [data-emoji-type]');
    const sample = () => {
      const holder = document.querySelector('[data-drawer]');
      const rect = holder.getBoundingClientRect();
      return [...holder.querySelectorAll('button[data-emoji-type]')]
        .filter((item) => {
          const r = item.getBoundingClientRect();
          return r.bottom > rect.top + 2 && r.top < rect.bottom - 2;
        })
        .every((item) =>
          [...item.querySelectorAll('img')].some(
            (img) => img.complete && img.naturalWidth > 0 && getComputedStyle(img).opacity !== '0'
          )
        );
    };
    const height = await page.evaluate(() => window.packTests.drawerHeight());
    for (let top = 0; top < height; top += 240) {
      await page.evaluate((top) => window.packTests.drawerScroll(top), top);
      await page.waitForFunction(sample);
      await page.waitForTimeout(60);
    }
    await page.evaluate(() => window.packTests.drawerScroll(0));
    await page.waitForFunction(sample);
    // Let poster preparation, deferred still reduction and pending prefetch
    // finish before the warm run.
    await page.waitForFunction(
      () =>
        window.packTests.resourceStats().queued === 0 &&
        window.packTests.resourceStats().speculative === 0 &&
        window.packTests.resourceStats().running === 0 &&
        window.packTests.resourceStats().reducing === 0 &&
        window.packTests.resourceStats().ready === 400
    );
    await page.waitForTimeout(200);
    const warmRequests = requests;
    const scrolling = await page.evaluate(async () => {
      let frames = 0;
      let missing = 0;
      let text = 0;
      const misses = [];
      const height = window.packTests.drawerHeight();
      const canvas = document.createElement('canvas');
      canvas.width = 16;
      canvas.height = 16;
      const ctx = canvas.getContext('2d');
      let blankArtwork = 0;
      const frame = () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => {
            frames += 1;
            const holder = document.querySelector('[data-drawer]');
            const rect = holder.getBoundingClientRect();
            for (const item of holder.querySelectorAll('button[data-emoji-type]')) {
              const r = item.getBoundingClientRect();
              if (r.bottom <= rect.top + 2 || r.top >= rect.bottom - 2) continue;
              const images = [...item.querySelectorAll('img')].filter(
                (img) => img.complete && img.naturalWidth && getComputedStyle(img).opacity !== '0'
              );
              if (!images.length) {
                if (misses.length < 12)
                  misses.push({
                    frame: frames,
                    item: item.getAttribute('data-emoji-data'),
                    html: item.innerHTML,
                  });
                missing += 1;
                if (item.textContent.includes(':emoji-')) text += 1;
              } else if (frames % 20 === 0) {
                ctx.clearRect(0, 0, 16, 16);
                ctx.drawImage(images[0], 0, 0, 16, 16);
                const pixels = ctx.getImageData(0, 0, 16, 16).data;
                if (!pixels.some((value, index) => index % 4 === 3 && value > 0)) blankArtwork += 1;
              }
            }
            resolve();
          })
        );
      for (let pass = 0; pass < 5; pass += 1) {
        for (let top = 0; top < height; top += 24) {
          window.packTests.drawerScroll(top);
          await frame();
        }
        for (let top = height; top >= 0; top -= 24) {
          window.packTests.drawerScroll(top);
          await frame();
        }
      }
      // Fast direction reversals use the same retained previews.
      for (const top of [height, 0, height / 2, 0]) {
        window.packTests.drawerScroll(top);
        await frame();
        await frame();
      }
      return {
        frames,
        missing,
        text,
        misses,
        blankArtwork,
        resources: window.packTests.resourceStats(),
      };
    });
    assert.equal(scrolling.missing, 0, JSON.stringify(scrolling));
    assert.equal(scrolling.text, 0);
    assert.equal(scrolling.blankArtwork, 0);
    assert.equal(requests, warmRequests, 'warm scrolling repeated network transfers');
    await page.screenshot({ path: 'tmp/pack-media/drawer-' + width + '-' + dpr + '.png' });
    await page.evaluate(() => window.packTests.unmount());
    await page.waitForTimeout(50);
    await page.evaluate(() => window.packTests.mountDrawer());
    await page.waitForFunction(sample);
    assert.equal(requests, warmRequests, 'reopening drawer refetched retained content');
    // New page in the same context: persistent warm cache must survive reload.
    await page.waitForTimeout(100);
    await page.reload();
    await page.waitForFunction(() => window.packTests);
    await page.evaluate(() => {
      window.packTests.setting('mediaAutoLoad', 'always');
      window.packTests.mountDrawer();
    });
    await page.waitForFunction(sample);
    assert.equal(
      requests,
      warmRequests,
      'disk-warm reload refetched content: ' +
        JSON.stringify({ scrolling, height, added: urls.slice(warmRequests, warmRequests + 5) })
    );
    console.log('Drawer:', JSON.stringify({ width, dpr, requests, ...scrolling }));
    await context.close();
  }

  const blocked = await browser.newContext();
  const blockedPage = await blocked.newPage();
  await blockedPage.addInitScript(() => {
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (name, version) =>
      name === 'dirac-pack-media' ? /** @type {any} */ ({}) : open(name, version);
  });
  await blockedPage.route('**/__media/**', (route) =>
    route.fulfill({ contentType: 'image/png', body: png })
  );
  await ready(blockedPage);
  const blockedMs = await blockedPage.evaluate(async () => {
    const start = performance.now();
    if (!(await window.packTests.resolve({ persist: true })))
      throw new Error('blocked storage hid network image');
    return performance.now() - start;
  });
  assert.ok(blockedMs < 1500, 'storage open blocked foreground load');
  await blocked.close();
  console.log('Blocked storage:', blockedMs);

  const recovery = await browser.newContext();
  const page = await recovery.newPage();
  await page.clock.install();
  let fail = true;
  let animationUpgrade = false;
  let failAnimation = false;
  let requests = 0;
  await page.route('**/__media/**', async (route) => {
    requests += 1;
    const asked = new URL(route.request().url());
    // The animated original: the picture itself, asked without a size.
    if (
      animationUpgrade &&
      asked.pathname.endsWith('/fixture/graphic') &&
      !asked.searchParams.get('width')
    ) {
      await route.fulfill(
        failAnimation
          ? { status: 503, body: 'Try again' }
          : { contentType: 'image/gif', body: fixtures.gif }
      );
      return;
    }
    await route.fulfill(
      fail ? { status: 503, body: 'Unavailable' } : { contentType: 'image/png', body: png }
    );
  });
  await ready(page);
  await page.evaluate(() => {
    window.packTests.setting('mediaAutoLoad', 'always');
    window.packTests.mountMedia(12, false);
  });
  await page.waitForResponse(
    (response) =>
      response.url().includes('/__media/') && !new URL(response.url()).searchParams.get('width')
  );
  await page.waitForTimeout(100);
  assert.equal(requests, 2, 'repeated reactions did not share failure requests');
  fail = false;
  await page.clock.fastForward(3500);
  await page.waitForFunction(() => document.querySelector('#root img')?.complete);
  await page.waitForFunction(() => window.packTests.resourceStats().running === 0);
  // Recovery needs only the unknown original once; the thumbnail is not retried.
  assert.equal(requests, 3, 'visible reactions failed to share automatic recovery');
  await page.evaluate(() => window.packTests.reset());
  animationUpgrade = true;
  failAnimation = true;
  requests = 0;
  await page.evaluate(() =>
    window.packTests.mountMedia(1, false, {
      is_animated: true,
      size: 100000,
      thumbnail_url: 'mxc://fixture/still',
      thumbnail_info: { w: 128, h: 128 },
    })
  );
  await page.waitForResponse((response) => response.status() === 503);
  await page.waitForFunction(() => document.querySelector('#root img')?.complete);
  failAnimation = false;
  await page.clock.fastForward(3500);
  // `waitForFunction` takes the promise of an async condition for a yes.
  await eventually(() =>
    page.evaluate(async () => {
      const image = document.querySelector('#root img[data-mxc]');
      return !!image?.complete && (await (await fetch(image.src)).blob()).type === 'image/gif';
    })
  );
  await page.evaluate(() => window.packTests.reset());
  assert.equal(
    (await page.evaluate(() => window.packTests.resourceStats())).urls,
    0,
    'logout leaked display URLs'
  );
  await recovery.close();
  assert.deepEqual(errors, []);
  console.log('Recovery and logout: passed');
} finally {
  await browser.close();
}
