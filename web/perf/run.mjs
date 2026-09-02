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
    ],
  });
  // First run only: put the session into localStorage before the app boots.
  await context.addInitScript(
    ({ s, hs, cache }) => {
      if (!localStorage.getItem('cinny_access_token')) {
        localStorage.setItem('cinny_access_token', s.accessToken);
        localStorage.setItem('cinny_device_id', s.deviceId);
        localStorage.setItem('cinny_user_id', s.userId);
        localStorage.setItem('cinny_hs_base_url', hs);
      }
      localStorage.setItem('dirac_perf', '1');
      localStorage.setItem('dirac_perf_raw_ids', '1');
      if (cache === 'empty') localStorage.removeItem('cinny_message_cache');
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
        localStorage.setItem('cinny_message_cache', JSON.stringify(c));
      }
    },
    { s: session, hs: HS, cache: has('fullcache') ? 'full' : has('emptycache') ? 'empty' : 'keep' }
  );
  const page = context.pages()[0] ?? (await context.newPage());
  page.on('pageerror', (e) => log('pageerror', String(e.message).slice(0, 160)));
  page.on('requestfailed', (r) =>
    log('requestfailed', r.url().split('?')[0].slice(0, 140), r.failure()?.errorText)
  );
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
    // Aim at the last (visible) row; clamp into the viewport.
    const box = await page.locator('[data-message-id]').last().boundingBox();
    const vp = page.viewportSize();
    const x = Math.min(vp.width - 20, Math.max(20, box.x + box.width / 2));
    const y = Math.min(vp.height - 20, Math.max(20, box.y + box.height / 2));
    await page.mouse.move(x, y);
    const rowsBefore = await page.locator('[data-message-id]').count();
    const scrollDiag = () =>
      page.evaluate(() => {
        let el = document.querySelector('[data-message-id]');
        while (el && el !== document.body) {
          const o = getComputedStyle(el).overflowY;
          if ((o === 'auto' || o === 'scroll') && el.scrollHeight > el.clientHeight) break;
          el = el.parentElement;
        }
        return el && el !== document.body
          ? {
              scrollTop: Math.round(el.scrollTop),
              scrollHeight: el.scrollHeight,
              clientHeight: el.clientHeight,
            }
          : null;
      });
    log('scroll diag start', JSON.stringify(await scrollDiag()));
    for (let i = 0; i < steps; i += 1) {
      await page.mouse.wheel(0, -400);
      await sleep(120);
    }
    await sleep(2000);
    for (let i = 0; i < steps; i += 1) {
      await page.mouse.wheel(0, 400);
      await sleep(120);
    }
    await sleep(2000);
    const rowsAfter = await page.locator('[data-message-id]').count();
    log('scroll rows before/after', rowsBefore, rowsAfter);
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
    await sleep(seconds * 1000);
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
