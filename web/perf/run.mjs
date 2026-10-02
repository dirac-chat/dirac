#!/usr/bin/env node
/*
 * Scenario runner: drives the app in a headless Chromium (Edge/Chrome channel)
 * with the in-app perf probe enabled, then saves the probe dump (and optionally
 * a CPU profile) to perf/dumps/.
 *
 *   PERF_SESSIONS=~/.dirac-perf/sessions.json node perf/run.mjs boot
 *   node perf/run.mjs switch --rooms dm-peer1,group-7 --times 10
 *   node perf/run.mjs send --room dm-peer1 --count 10
 *   node perf/run.mjs type --room dm-peer1 --chars 200
 *   node perf/run.mjs scroll --room dm-peer2-media --steps 30
 *   node perf/run.mjs idle --room dm-peer1 --seconds 300
 *   node perf/run.mjs all
 *
 * Flags: --url http://localhost:8080  --session client  --label name
 *        --cpuprofile (record a CDP CPU profile for the scenario)  --headed
 *        --trace (record a devtools.timeline trace; analyze with perf/analyze.mjs trace)
 *        --fullcache (pre-fill the 5000-entry localStorage message cache, as a long-used client has)
 *        --emptycache (clear that cache before the run)
 *
 * The browser profile persists in ~/.dirac-perf/profile-<session> so the client's
 * sync and crypto stores survive between runs (a device must keep one Olm account).
 * Requires playwright-core (npm i --no-save playwright-core) and Edge or Chrome.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const cmd = args[0] ?? 'all';
const flag = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const has = (name) => args.includes(`--${name}`);

const URL_BASE = flag('url', 'http://localhost:8080');
const SESSION_KEY = flag('session', 'client');
const LABEL = flag('label', cmd);
const HS = process.env.PERF_HS || 'https://matrix.example.org';
const SESSIONS_PATH =
  process.env.PERF_SESSIONS || path.join(os.homedir(), '.dirac-perf', 'sessions.json');
const sessions = JSON.parse(fs.readFileSync(SESSIONS_PATH, 'utf8'));
const session = sessions[SESSION_KEY];
if (!session) throw new Error(`no session ${SESSION_KEY}`);
const ROOMS_PATH = path.join(path.dirname(SESSIONS_PATH), 'perf-rooms.json');
const rooms = fs.existsSync(ROOMS_PATH) ? JSON.parse(fs.readFileSync(ROOMS_PATH, 'utf8')) : {};
const profileDir = path.join(
  path.dirname(SESSIONS_PATH),
  `profile-${SESSION_KEY.replace(/[^a-z0-9]/gi, '_')}`
);
const dumpsDir = path.resolve('perf/dumps');
fs.mkdirSync(dumpsDir, { recursive: true });

// Console volume for the whole run. The SDK's own logging is a cost too: each
// entry is formatted on the main thread and devtools renders all of them.
const consoleStats = { byType: new Map(), byHead: new Map() };
const noteConsole = (m) => {
  const type = m.type();
  consoleStats.byType.set(type, (consoleStats.byType.get(type) ?? 0) + 1);
  // Group by the first line with ids blanked out, so the tally shows which log
  // sites dominate rather than one line per event.
  const head = m
    .text()
    .split('\n')[0]
    .replace(/[!$][A-Za-z0-9_-]{8,}(:[a-z0-9.-]+)?/g, '<id>')
    .replace(/@[a-z0-9._=-]+:[a-z0-9.-]+/gi, '<user>')
    .slice(0, 90);
  consoleStats.byHead.set(head, (consoleStats.byHead.get(head) ?? 0) + 1);
};
const printConsoleStats = () => {
  const total = [...consoleStats.byType.values()].reduce((a, b) => a + b, 0);
  const byType = [...consoleStats.byType].map(([k, v]) => `${k}=${v}`).join(' ');
  log(`console entries: ${total} (${byType})`);
  [...consoleStats.byHead]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .forEach(([head, n]) => log(`  ${String(n).padStart(5)}  ${head}`));
};

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Percentile helper for node-side stats over PerfRecord.dur arrays pulled back
// via window.__diracPerf.records() (mirrors the `pct` used inside perf.ts's
// own summarize(), which only runs in-page).
const pct = (arr, p) => {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

// Count of /messages (back-pagination) requests seen so far this run, tallied
// by the page.on('request') listener installed in launch().
let paginationRequests = 0;
// Count of media download requests (encrypted attachments fetched for
// decrypt+display) seen so far this run, tallied the same way.
let mediaDownloadRequests = 0;
const MEDIA_DOWNLOAD_RE = /\/_matrix\/(client\/v1\/media\/download|media\/v3\/download)\//;

// How many timeline <img> elements exist right now, and how many of them have
// actually finished loading (complete && naturalWidth > 0). If this stays at
// 0 loaded while rows/window grow, images are not decoding - either native
// lazy-loading is replacing them with placeholders and deferring the load
// (see the console "Images loaded lazily..." message), or the app's own
// visibility gating for fetch+decrypt never triggers in this environment.
const imageDiag = (page) =>
  page.evaluate(() => {
    const imgs = [...document.querySelectorAll('[data-message-id] img')];
    const loaded = imgs.filter((img) => img.complete && img.naturalWidth > 0);
    return { imgs: imgs.length, loaded: loaded.length };
  });

const roomPath = (key) => {
  const roomId = rooms[key];
  if (!roomId) throw new Error(`unknown room ${key}`);
  const isDm = key.startsWith('dm-');
  return `${URL_BASE}/#/${isDm ? 'direct' : 'home'}/${encodeURIComponent(roomId)}`;
};

const launch = async () => {
  const channel = process.env.PERF_BROWSER_CHANNEL || 'msedge';
  const context = await chromium.launchPersistentContext(profileDir, {
    channel,
    headless: !has('headed'),
    viewport: { width: 1400, height: 900 },
    args: [
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--enable-precise-memory-info',
      // Headless Chromium/Edge otherwise treats every `loading="lazy"` <img>
      // as if on a restricted connection: it swaps in a placeholder and
      // defers the real decode/paint (logged as "Images loaded lazily and
      // replaced with placeholders. Load events are deferred."). The app's
      // own fetch+decrypt still runs (media download requests happen fine),
      // but the <img> never reaches complete/naturalWidth>0, so the decode
      // cost we're trying to reproduce never shows up as main-thread work.
      // Tried and rejected: `--disable-features=LazyImageLoading` and
      // `--disable-blink-features=LazyFrameLoading,LazyImageLoading` (Chromium
      // does merge repeated --disable-features/--disable-blink-features
      // occurrences with Playwright's own defaults - confirmed via child
      // process command lines - so this wasn't a merge conflict; the flags
      // just don't gate this behavior); `--force-effective-connection-type`
      // and `--headless=old` also had no effect. `--disable-lazy-loading` is
      // the one switch that actually turns this off.
      '--disable-lazy-loading',
    ],
  });
  // First run only: put the session into localStorage before the app boots.
  await context.addInitScript(
    ({ s, hs, cache }) => {
      if (!localStorage.getItem('dirac_access_token')) {
        localStorage.setItem('dirac_access_token', s.accessToken);
        localStorage.setItem('dirac_device_id', s.deviceId);
        localStorage.setItem('dirac_user_id', s.userId);
        localStorage.setItem('dirac_hs_base_url', hs);
      }
      localStorage.setItem('dirac_perf', '1');
      localStorage.setItem('dirac_perf_raw_ids', '1');
      if (cache === 'empty') localStorage.removeItem('dirac_message_cache');
      if (cache === 'full') {
        // Simulate a long-used client: 5000 cached messages of realistic size.
        const c = {};
        const now = Date.now();
        for (let i = 0; i < 5000; i += 1) {
          const len = 40 + ((i * 7919) % 260);
          c['$perfcache' + i] = {
            body: 'x'.repeat(len),
            sender: '@perf-cache-user:example.org',
            ts: now - (5000 - i) * 60000,
            msgtype: 'm.text',
          };
        }
        localStorage.setItem('dirac_message_cache', JSON.stringify(c));
      }
    },
    { s: session, hs: HS, cache: has('fullcache') ? 'full' : has('emptycache') ? 'empty' : 'keep' }
  );
  const page = context.pages()[0] ?? (await context.newPage());
  page.on('pageerror', (e) => log('pageerror', String(e.message).slice(0, 160)));
  page.on('requestfailed', (r) =>
    log('requestfailed', r.url().split('?')[0].slice(0, 140), r.failure()?.errorText)
  );
  page.on('request', (r) => {
    if (/\/messages(\?|$)/.test(r.url())) paginationRequests += 1;
    if (MEDIA_DOWNLOAD_RE.test(r.url())) mediaDownloadRequests += 1;
  });
  page.on('console', (m) => {
    noteConsole(m);
    if (m.type() === 'error') {
      const t = m.text();
      if (/One time key|not active|UNKNOWN_TOKEN/.test(t)) log('console.error', t.slice(0, 160));
    }
  });
  return { context, page };
};

const waitForClient = async (page) => {
  await page.goto(`${URL_BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => window.__diracPerf && ['PREPARED', 'SYNCING'].includes(window.__diracPerf.context().sync),
    null,
    { timeout: 120000 }
  );
  const vis = await page.evaluate(() => document.visibilityState);
  const raf = await page.evaluate(
    () =>
      new Promise((res) => {
        let ok = false;
        requestAnimationFrame(() => {
          ok = true;
        });
        setTimeout(() => res(ok), 300);
      })
  );
  log('client ready; visibility', vis, 'raf', raf);
  if (!raf) throw new Error('animation frames are not running; measurements would be meaningless');
};

const perfClear = (page) => page.evaluate(() => window.__diracPerf.clear());
const perfSave = async (page, label) => {
  const res = await page.evaluate((l) => window.__diracPerf.save(l), label);
  const summary = await page.evaluate(() => window.__diracPerf.summary());
  log('saved', res.file);
  return summary;
};

const printSummary = (s) => {
  console.log(
    JSON.stringify(
      {
        longFrames: s.longFrames,
        longFrameMs: s.longFrameMs,
        worstFrameMs: s.worstFrameMs,
        slowInputEvents: s.slowInputEvents,
        measures: s.measures,
        byAttribution: s.byAttribution.slice(0, 8),
        byIndexerState: s.byIndexerState,
      },
      null,
      1
    )
  );
};

let tracer = null;
let traceEvents = [];
const traceStart = async (page) => {
  if (!has('trace')) return;
  tracer = await page.context().newCDPSession(page);
  traceEvents = [];
  tracer.on('Tracing.dataCollected', (d) => traceEvents.push(...d.value));
  await tracer.send('Tracing.start', {
    categories:
      'devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.frame,blink.user_timing,latencyInfo,v8.execute,toplevel',
    transferMode: 'ReportEvents',
  });
};
const traceStop = async (label) => {
  if (!tracer) return;
  const done = new Promise((r) => tracer.once('Tracing.tracingComplete', r));
  await tracer.send('Tracing.end');
  await done;
  const file = path.join(
    dumpsDir,
    `${new Date().toISOString().replace(/[:.]/g, '-')}-${label}.trace.json`
  );
  fs.writeFileSync(file, JSON.stringify({ traceEvents }));
  log('trace', path.relative(process.cwd(), file), traceEvents.length, 'events');
  await tracer.detach();
  tracer = null;
};

let cdp = null;
const cpuStart = async (page) => {
  if (!has('cpuprofile')) return;
  cdp = await page.context().newCDPSession(page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
  await cdp.send('Profiler.start');
};
const cpuStop = async (label) => {
  if (!cdp) return;
  const { profile } = await cdp.send('Profiler.stop');
  const file = path.join(
    dumpsDir,
    `${new Date().toISOString().replace(/[:.]/g, '-')}-${label}.cpuprofile`
  );
  fs.writeFileSync(file, JSON.stringify(profile));
  log('cpu profile', path.relative(process.cwd(), file));
  await cdp.detach();
  cdp = null;
};

const openRoom = async (page, key) => {
  await page.goto(roomPath(key), { waitUntil: 'commit' });
  await page.waitForSelector('[data-message-id]', { timeout: 60000 });
  await page.waitForFunction(() => !!window.__diracPerf, null, { timeout: 30000 });
  await dismissPrompts(page);
};

// One-time prompts that would otherwise intercept clicks (link previews, setup nags).
const dismissPrompts = async (page) => {
  for (const name of ['Keep off', 'Not now', 'Later', 'Skip', 'Dismiss']) {
    const btn = page.getByRole('button', { name, exact: true }).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click().catch(() => undefined);
      await sleep(300);
    }
  }
};

const composer = (page) => page.locator('[contenteditable="true"]').first();

// Aim at the center of the timeline's own scroll container (the ancestor of
// the message rows with overflow-y: auto/scroll and real overflow), not at a
// specific row. In a media room the last row can be a tall image; clamping
// its center into the viewport can then land past the container's bottom
// edge, on the composer.
const scrollTarget = (page) =>
  page.evaluate(() => {
    let el = document.querySelector('[data-message-id]');
    while (el && el !== document.body) {
      const o = getComputedStyle(el).overflowY;
      if ((o === 'auto' || o === 'scroll') && el.scrollHeight > el.clientHeight) break;
      el = el.parentElement;
    }
    if (!el || el === document.body) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  });

// DOM row count alone is a poor progress signal: the virtual paginator trims
// its rendered window back down once the view returns to the live end, so a
// naive before/after count taken after an up-then-down round trip can look
// unchanged even though a large backfill happened while scrolled up. Report
// the paginator's own `window` size (from the perf context) too, so callers
// can track the peak instead of a single snapshot.
const timelineDiag = (page) =>
  page.evaluate(() => ({
    rows: document.querySelectorAll('[data-message-id]').length,
    window: window.__diracPerf ? window.__diracPerf.context().window : undefined,
  }));

// The ImageViewer (see src/app/components/image-viewer/ImageViewer.tsx) is
// rendered through the shared AttachmentViewerOverlay, whose folds <Overlay>
// portals into document.body only while open (see folds/src/components/
// overlay/Overlay.tsx and .../portal/Portal.tsx) and renders nothing when
// closed. Its close button always carries this aria-label (compact and wide
// layouts both use it), so its mere presence is a build-independent way to
// tell whether the viewer is open - no vanilla-extract class name (which is
// hashed per build) needed.
const VIEWER_CLOSE_SELECTOR = '[aria-label="Close image viewer"]';

// Walk up from the close button to the element sitting directly under <body>
// (the Overlay's own portaled root) to scope queries to "inside the viewer"
// without depending on any CSS class.
const viewerImageDiag = (page) =>
  page.evaluate((sel) => {
    const closeBtn = document.querySelector(sel);
    if (!closeBtn) return { imgs: 0, loaded: 0 };
    let root = closeBtn;
    while (root.parentElement && root.parentElement !== document.body) root = root.parentElement;
    const imgs = [...root.querySelectorAll('img')].filter(
      (img) => !img.closest('[data-message-id]')
    );
    const loaded = imgs.filter((img) => img.complete && img.naturalWidth > 0);
    return { imgs: imgs.length, loaded: loaded.length };
  }, VIEWER_CLOSE_SELECTOR);

// The main (full-size) image sits loose in the viewer's content area; the
// only other <img>s in the viewer are gallery thumbnails, each wrapped in a
// <button> (see the gallery strip in ImageViewer.tsx) - so "not inside a
// button" singles the main image out without needing its (hashed) class.
const mainImageLoaded = (page) =>
  page.evaluate((sel) => {
    const closeBtn = document.querySelector(sel);
    if (!closeBtn) return false;
    let root = closeBtn;
    while (root.parentElement && root.parentElement !== document.body) root = root.parentElement;
    const main = [...root.querySelectorAll('img')].find((img) => !img.closest('button'));
    return !!(main && main.complete && main.naturalWidth > 0);
  }, VIEWER_CLOSE_SELECTOR);

// Pick the k-th currently loaded timeline image (cycling through however
// many are available), scroll it into view and return its viewport center so
// the caller can click it with page.mouse, matching the coordinate-based
// interaction style used by the scroll scenario. Selection is not
// pre-filtered by current on-screen visibility: the virtualized timeline
// commonly keeps loaded images rendered just outside the viewport (e.g. above
// the fold behind the composer), and scrollIntoView below brings whichever
// one is picked into view before the caller reads its rect.
const pickTimelineImage = (page, k) =>
  page.evaluate((k) => {
    const imgs = [...document.querySelectorAll('[data-message-id] img')].filter(
      (img) => img.complete && img.naturalWidth > 0
    );
    if (imgs.length === 0) return null;
    const el = imgs[k % imgs.length];
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, k);

// Decrypt+decode of the initial timeline images is async and its latency
// varies run to run, so a single point-in-time pickTimelineImage() can miss
// even though the image finishes loading moments later. Poll instead of
// treating a momentary miss as "no image available".
const waitForTimelineImage = async (page, k, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const target = await pickTimelineImage(page, k);
    if (target) return target;
    if (Date.now() >= deadline) return null;
    await sleep(150);
  }
};

/* ---------- scenarios ---------- */
const scenarios = {
  async boot(page) {
    await sleep(15000);
  },
  async switch(page) {
    const keys = flag('rooms', 'dm-peer1,group-7,dm-peer2-media,dm-peer3-small').split(',');
    const times = Number(flag('times', '10'));
    await openRoom(page, keys[0]);
    await sleep(3000);
    await perfClear(page);
    for (let i = 0; i < times; i += 1) {
      const key = keys[(i + 1) % keys.length];
      await openRoom(page, key);
      await sleep(2500);
    }
    await sleep(2000);
  },
  async send(page) {
    const key = flag('room', 'dm-peer1');
    const count = Number(flag('count', '10'));
    await openRoom(page, key);
    await sleep(3000);
    await perfClear(page);
    const box = composer(page);
    for (let i = 0; i < count; i += 1) {
      await box.click();
      await page.keyboard.type(`perf send ${i} ${'x'.repeat(10 + (i % 5) * 7)}`, {
        delay: Number(flag('typedelay', '15')),
      });
      await page.keyboard.press('Enter');
      await sleep(4000);
    }
    await sleep(3000);
  },
  async type(page) {
    const key = flag('room', 'dm-peer1');
    const chars = Number(flag('chars', '200'));
    await openRoom(page, key);
    await sleep(3000);
    await perfClear(page);
    const box = composer(page);
    await box.click();
    const text = 'the quick brown fox jumps over the lazy dog and keeps running '
      .repeat(6)
      .slice(0, chars);
    await page.keyboard.type(text, { delay: 60 });
    await sleep(1500);
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Backspace');
    await sleep(1000);
  },
  async scroll(page) {
    const key = flag('room', 'dm-peer2-media');
    const steps = Number(flag('steps', '30'));
    await openRoom(page, key);
    await sleep(3000);
    await perfClear(page);
    // Aim at the center of the timeline's own scroll container rather than at
    // the last row: that row can be a tall image, and clamping its center into
    // the viewport could in principle land past the container's bottom edge,
    // on the composer. (Verified this fixture does NOT hit that case - the
    // last row here is text - but it's a cheap robustness improvement over a
    // row-shaped target that can vary a lot in media rooms.)
    const target = await scrollTarget(page);
    if (!target) throw new Error('no scrollable timeline container found');
    await page.mouse.move(target.x, target.y);
    // The real cause of the old "rows before/after 10 11" report: a naive
    // snapshot before scrolling and another after an up-then-down round trip
    // both land near the live end, where the virtual paginator keeps its
    // rendered window small. In between, scrolling up does back-paginate (see
    // 'scroll diag top' / the /messages count below) - the metric just never
    // looked at the right moment. Track the peak window/rows instead.
    const peak = { rows: 0, window: 0, imgs: 0, loaded: 0 };
    const notePeak = async () => {
      const s = await timelineDiag(page);
      const im = await imageDiag(page);
      peak.rows = Math.max(peak.rows, s.rows);
      peak.window = Math.max(peak.window, s.window ?? 0);
      peak.imgs = Math.max(peak.imgs, im.imgs);
      peak.loaded = Math.max(peak.loaded, im.loaded);
      return { ...s, ...im };
    };
    log('scroll diag start', JSON.stringify(await notePeak()));
    const backfills0 = paginationRequests;
    const media0 = mediaDownloadRequests;
    for (let i = 0; i < steps; i += 1) {
      await page.mouse.wheel(0, -400);
      await sleep(120);
      if (i % 5 === 4) await notePeak();
    }
    await sleep(2000);
    const top = await notePeak();
    log('scroll diag top', JSON.stringify(top));
    for (let i = 0; i < steps; i += 1) {
      await page.mouse.wheel(0, 400);
      await sleep(120);
      if (i % 5 === 4) await notePeak();
    }
    await sleep(2000);
    const end = await notePeak();
    log('scroll diag end', JSON.stringify(end));
    log(
      'scroll peak rows/window',
      peak.rows,
      peak.window,
      '| /messages scrollbacks',
      paginationRequests - backfills0
    );
    log(
      'scroll peak images loaded/total',
      peak.loaded,
      '/',
      peak.imgs,
      '| media download requests',
      mediaDownloadRequests - media0
    );
    if (peak.window <= end.window && paginationRequests === backfills0) {
      log('WARNING: the timeline never paginated - the wheel did not reach the scroller');
    }
  },
  // Opens the same media room's ImageViewer repeatedly, clicking through
  // distinct timeline images, to see whether re-opening a previously-viewed
  // (or shared-cache) image re-fetches/re-decrypts it from the network.
  async gallery(page) {
    const key = flag('room', 'group-media-heavy');
    const times = Number(flag('times', '4'));
    await openRoom(page, key);
    await sleep(3000);
    await perfClear(page);

    const opens = [];
    const total0 = mediaDownloadRequests;
    for (let i = 0; i < times; i += 1) {
      const media0 = mediaDownloadRequests;
      const target = await waitForTimelineImage(page, i);
      if (!target) {
        log(`gallery open ${i}: no loaded timeline image available, skipping`);
        continue;
      }
      await page.mouse.move(target.x, target.y);
      const t0 = Date.now();
      await page.mouse.click(target.x, target.y);
      await page
        .waitForFunction((sel) => !!document.querySelector(sel), VIEWER_CLOSE_SELECTOR, {
          timeout: 5000,
        })
        .catch(() => {});

      let mainLoadMs = null;
      while (Date.now() - t0 < 2500) {
        if (await mainImageLoaded(page)) {
          mainLoadMs = Date.now() - t0;
          break;
        }
        await sleep(50);
      }
      const remain = 2500 - (Date.now() - t0);
      if (remain > 0) await sleep(remain);

      const vdiag = await viewerImageDiag(page);
      const mediaThisOpen = mediaDownloadRequests - media0;
      log(
        `gallery open ${i}: media requests`,
        mediaThisOpen,
        '| viewer images loaded/total',
        vdiag.loaded,
        '/',
        vdiag.imgs,
        '| main image load ms',
        mainLoadMs ?? 'timeout'
      );
      opens.push({ i, mediaThisOpen, ...vdiag, mainLoadMs });

      await dismissPrompts(page);
      await page.keyboard.press('Escape').catch(() => undefined);
      const closed = await page
        .waitForFunction((sel) => !document.querySelector(sel), VIEWER_CLOSE_SELECTOR, {
          timeout: 3000,
        })
        .then(() => true)
        .catch(() => false);
      if (!closed) {
        const closeBtn = page.getByRole('button', { name: 'Close image viewer' }).first();
        await closeBtn.click().catch(() => undefined);
        await page
          .waitForFunction((sel) => !document.querySelector(sel), VIEWER_CLOSE_SELECTOR, {
            timeout: 3000,
          })
          .catch(() => undefined);
      }
      await sleep(1000);
    }

    const totalMedia = mediaDownloadRequests - total0;
    const loadTimes = opens.map((o) => o.mainLoadMs).filter((v) => v !== null);
    const avgLoadMs = loadTimes.length
      ? Math.round(loadTimes.reduce((a, b) => a + b, 0) / loadTimes.length)
      : null;
    log(
      'gallery totals: opens',
      opens.length,
      '| total media download requests',
      totalMedia,
      '| avg main image load ms',
      avgLoadMs,
      '| per-open media requests',
      opens.map((o) => o.mediaThisOpen),
      '| per-open main load ms',
      opens.map((o) => o.mainLoadMs)
    );
  },
  // Hover the pointer down and back up over every currently-rendered timeline
  // row, one pass at a time, to measure the cost of the CSS-driven hover
  // toolbar reveal (Message.tsx / styles.css.ts): React commits it triggers
  // (via PerfProfiler, >4ms), long animation frames, and slow pointer events
  // (Event Timing API, >48ms) - all already threshold-filtered on push by
  // perf.ts, so no re-filtering is needed here.
  async hover(page) {
    const key = flag('room', 'group-7');
    const passes = Number(flag('passes', '3'));
    await openRoom(page, key);
    await sleep(3000);
    await perfClear(page);

    // Bounding boxes of every row currently rendered AND on-screen (a
    // virtualized timeline keeps some rows mounted just outside the
    // viewport; hovering those wouldn't exercise the reveal at all).
    const getRowCenters = () =>
      page.evaluate(() => {
        const vh = window.innerHeight;
        return [...document.querySelectorAll('[data-message-id]')]
          .map((el) => {
            const r = el.getBoundingClientRect();
            return { y: r.y, cx: Math.round(r.x + r.width / 2), cy: Math.round(r.y + r.height / 2) };
          })
          .filter((r) => r.cy >= 0 && r.cy <= vh)
          .sort((a, b) => a.y - b.y);
      });

    let rowsHovered = 0;
    for (let p = 0; p < passes; p += 1) {
      const rows = await getRowCenters();
      for (const r of rows) {
        await page.mouse.move(r.cx, r.cy);
        rowsHovered += 1;
        await sleep(60);
      }
      for (const r of [...rows].reverse()) {
        await page.mouse.move(r.cx, r.cy);
        rowsHovered += 1;
        await sleep(60);
      }
      log(`hover pass ${p + 1}/${passes}: rows`, rows.length);
      await sleep(1500);
    }

    const records = await page.evaluate(() => window.__diracPerf.records());
    const byKind = (kind) => records.filter((r) => r.kind === kind);
    const sumMs = (arr) => Math.round(arr.reduce((a, b) => a + b.dur, 0));
    const maxMs = (arr) => (arr.length ? Math.round(Math.max(...arr.map((r) => r.dur))) : 0);

    const commits = byKind('commit');
    const loafs = byKind('loaf');
    const events = byKind('event');

    log(
      'hover commits (React Profiler, >4ms)',
      commits.length,
      '| totalMs',
      sumMs(commits),
      '| maxMs',
      maxMs(commits)
    );
    log('hover loaf (long animation frames)', loafs.length, '| totalMs', sumMs(loafs));
    log(
      'hover slow pointer events (Event Timing, >48ms)',
      events.length,
      '| p50Ms',
      Math.round(pct(events.map((r) => r.dur), 50)),
      '| maxMs',
      maxMs(events)
    );
    log('hover rows hovered (across all passes, both directions)', rowsHovered);
  },
  // Enable continuous backfetching (encrypted search indexer) for rooms, then idle.
  async backfill(page) {
    const keys = flag('rooms', 'dm-peer1,group-7').split(',');
    const seconds = Number(flag('seconds', '180'));
    await openRoom(page, keys[0]);
    await sleep(3000);
    for (const key of keys) {
      const res = await page.evaluate((id) => window.__diracPerf.enableBackfetch(id), rooms[key]);
      log('enableBackfetch', key, res);
    }
    await perfClear(page);
    const box = composer(page);
    await box.click();
    await sleep(seconds * 1000);
    log('indexer ctx', JSON.stringify(await page.evaluate(() => window.__diracPerf.context())));
  },
  async idle(page) {
    const key = flag('room', 'dm-peer1');
    const seconds = Number(flag('seconds', '300'));
    await openRoom(page, key);
    await sleep(3000);
    await perfClear(page);
    const box = composer(page);
    await box.click();
    const media0 = mediaDownloadRequests;
    const peak = { imgs: 0, loaded: 0 };
    const notePeak = async () => {
      const s = await timelineDiag(page);
      const im = await imageDiag(page);
      peak.imgs = Math.max(peak.imgs, im.imgs);
      peak.loaded = Math.max(peak.loaded, im.loaded);
      return { ...s, ...im };
    };
    log('idle diag start', JSON.stringify(await notePeak()));
    // Poll every 10s so an externally-triggered burst of new media (e.g.
    // perf/seed.mjs burst) mid-run is captured near its peak, not just at
    // the very end after everything has had time to settle.
    let elapsed = 0;
    while (elapsed < seconds * 1000) {
      const step = Math.min(10000, seconds * 1000 - elapsed);
      await sleep(step);
      elapsed += step;
      await notePeak();
    }
    const end = await notePeak();
    log('idle diag end', JSON.stringify(end));
    log(
      'idle peak images loaded/total',
      peak.loaded,
      '/',
      peak.imgs,
      '| media download requests',
      mediaDownloadRequests - media0
    );
  },
};

const run = async () => {
  const { context, page } = await launch();
  try {
    await waitForClient(page);
    const list = cmd === 'all' ? ['switch', 'send', 'type', 'scroll'] : [cmd];
    for (const name of list) {
      const fn = scenarios[name];
      if (!fn) throw new Error(`unknown scenario ${name}`);
      log('scenario', name);
      await cpuStart(page);
      await traceStart(page);
      await fn(page);
      await traceStop(`${LABEL}-${name}`);
      await cpuStop(`${LABEL}-${name}`);
      const summary = await perfSave(page, `${LABEL}-${name}`);
      printSummary(summary);
    }
  } finally {
    printConsoleStats();
    await context.close();
  }
};

run().catch((e) => {
  console.error('failed:', e?.message ?? e);
  process.exitCode = 1;
});
