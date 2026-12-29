// Paired long-history measurement against two served builds of the real app.
// Set DIRAC_TEST_HOMESERVER and two throwaway DIRAC_TEST_ACCOUNTS as for the
// live suites, then run:
//   node tests/long-timeline.browser.mjs http://127.0.0.1:8096 http://127.0.0.1:8097
// BACKEND_TEST_BROWSER=chromium,webkit runs both engines. Results are JSONL.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';
import {
  device,
  eventually,
  goOnUnverified,
  keepLinkPreviewsOff,
  png,
  signInsToAsk,
} from './support/homeserver.mjs';

const [candidate, baseline] = process.argv.slice(2);
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const engines = { chromium, webkit };
const browserNames = (process.env.BACKEND_TEST_BROWSER ?? 'chromium').split(',');
assert(
  candidate && baseline && homeserver && accounts.length >= 2,
  'Set both origins, a test homeserver and two throwaway accounts'
);
assert(
  browserNames.every((name) => engines[name]),
  'Use chromium or webkit'
);

const TOTAL = 2250;
const ROW = '[data-message-id]';
const PATIENCE = { timeout: 60_000 };
const ROOM_NAME = 'Long timeline measurement';
const reader = await device(homeserver, accounts[0]);
const sender = await device(homeserver, accounts[1]);
const room = await sender.createRoom({
  name: ROOM_NAME,
  preset: 'private_chat',
  invite: [reader.userId],
});
await reader.join(room);
const url = await sender.upload(png(96, [60, 110, 150]));
const ids = [];
for (let index = 0; index < TOTAL; index += 1) {
  const body = `History row ${index + 1}`;
  const variant = index % 20;
  const content = { msgtype: 'm.text', body };
  if (variant === 2) Object.assign(content, { msgtype: 'm.emote' });
  if (variant === 5) Object.assign(content, { msgtype: 'm.notice' });
  if (variant === 8)
    Object.assign(content, {
      body: `${body}\nA longer message with a second line.\nAnd a third line.`,
      format: 'org.matrix.custom.html',
      formatted_body: `<p><strong>${body}</strong></p><blockquote>A longer message with a second line.</blockquote><p>And a third line.</p>`,
    });
  if (variant === 11)
    Object.assign(content, {
      msgtype: 'm.image',
      url,
      info: { w: 96, h: 96, mimetype: 'image/png' },
    });
  if (variant === 14)
    Object.assign(content, {
      'm.relates_to': { 'm.in_reply_to': { event_id: ids[index - 2] } },
    });
  const author = index % 3 === 0 ? reader : sender;
  ids.push(await author.sendEvent(room, 'm.room.message', content));
}
// Both clients mark their event rows the same way. Locate the scroller from
// a fixture row because only the candidate marks it with a test ID.
const run = async (browserName, name, origin) => {
  const [lastEvent] = await sender.latest(room, 1);
  await reader.readUpTo(room, lastEvent.event_id);
  const profile = await mkdtemp(join(tmpdir(), 'dirac-long-timeline-'));
  let context;
  try {
    context = await engines[browserName].launchPersistentContext(profile, {
      headless: true,
      viewport: { width: 1280, height: 900 },
    });
    await context.route('**/config.json', (route) =>
      route.fulfill({
        json: {
          defaultHomeserver: 0,
          homeserverList: [homeserver],
          allowCustomHomeservers: false,
          hashRouter: { enabled: true, basename: '/' },
        },
      })
    );
    const page = context.pages()[0] ?? (await context.newPage());
    await keepLinkPreviewsOff(page);
    await goOnUnverified(page);
    await page.goto(`${origin}/#/login/${encodeURIComponent(homeserver)}/`);
    await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
    await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
    await page.getByRole('button', { name: /^(Login|Sign In)$/ }).click();
    await page.getByText(ROOM_NAME, { exact: true }).first().click(PATIENCE);
    // The second build signs in a further device, which is asked to verify
    // itself: once, but maybe seconds later, over the timeline. The wheel would
    // turn in that dialog then. That is over first.
    await eventually(async () => {
      await page.locator('body').click({ trial: true, timeout: 10_000 });
      return Object.keys(await signInsToAsk(page)).length === 0;
    }, PATIENCE);

    const markScroller = (eventId) =>
      page.locator(`[data-message-id="${eventId}"]`).evaluate(
        (row) => {
          let scroll = row.parentElement;
          while (scroll && !/^(auto|scroll)$/.test(getComputedStyle(scroll).overflowY)) {
            scroll = scroll.parentElement;
          }
          if (!scroll) throw new Error('Timeline scroller is missing');
          scroll.setAttribute('data-timeline-measurement', '');
        },
        undefined,
        PATIENCE
      );
    // The room's newest event: an earlier run may have added messages.
    await markScroller(lastEvent.event_id);
    const timeline = page.locator('[data-timeline-measurement]');
    await page.evaluate((events) => {
      Reflect.set(window, 'historyDepths', new Map(events.map((id, i) => [id, events.length - i])));
    }, ids);
    const cdp = browserName === 'chromium' ? await context.newCDPSession(page) : undefined;

    const snapshot = () =>
      timeline.evaluate((scroll, selector) => {
        const depths = Reflect.get(window, 'historyDepths');
        const rows = scroll.querySelectorAll(selector);
        const top = scroll.getBoundingClientRect().top;
        let low = 0;
        let high = rows.length;
        while (low < high) {
          const mid = Math.floor((low + high) / 2);
          if (rows[mid].getBoundingClientRect().bottom <= top) low = mid + 1;
          else high = mid;
        }
        let visibleDepth = 0;
        for (let i = low; i < rows.length && !visibleDepth; i += 1) {
          visibleDepth = depths.get(rows[i].getAttribute('data-message-id')) ?? 0;
        }
        let oldestDepth = 0;
        for (let i = 0; i < rows.length && !oldestDepth; i += 1) {
          oldestDepth = depths.get(rows[i].getAttribute('data-message-id')) ?? 0;
        }
        return { visibleDepth, oldestDepth, rows: rows.length, scrollTop: scroll.scrollTop };
      }, ROW);

    const metrics = async () => ({
      ...(await snapshot()),
      domNodes: await page.evaluate(() => {
        const walker = document.createTreeWalker(document);
        let count = 1;
        while (walker.nextNode()) count += 1;
        return count;
      }),
      jsHeapMiB: cdp ? (await cdp.send('Runtime.getHeapUsage')).usedSize / 1024 ** 2 : null,
    });

    const viewport = await timeline.boundingBox();
    assert(viewport, 'Timeline has no viewport');
    await page.mouse.move(viewport.x + viewport.width / 2, viewport.y + viewport.height / 2);

    // Sample after two animation frames so the change has had a chance to paint.
    const wheel = async (distance) => {
      await page.mouse.wheel(0, -distance);
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
          })
      );
      return snapshot();
    };

    const scrollThrough = async (depth) => {
      let position = await snapshot();
      let progress = performance.now();
      let deepest = position.visibleDepth;
      const gestures = [];
      while (deepest < depth) {
        const started = performance.now();
        position = await wheel(viewport.height * 0.8);
        gestures.push(performance.now() - started);
        if (position.visibleDepth > deepest) {
          deepest = position.visibleDepth;
          progress = performance.now();
        }
        assert(
          performance.now() - progress < 15_000,
          `Timeline stalled at row ${deepest} of ${depth}`
        );
      }
      gestures.sort((a, b) => a - b);
      return gestures[Math.ceil(gestures.length * 0.95) - 1] ?? null;
    };

    // Start at the edge of the mounted history. Measure from the gesture to
    // the first paint of the next older window, whether it came from the
    // client cache or needed a request.
    const olderPage = async () => {
      let before = await snapshot();
      const deadline = performance.now() + 15_000;
      while (performance.now() < deadline) {
        const started = performance.now();
        const after = await wheel(viewport.height * 0.8);
        if (after.oldestDepth > before.oldestDepth) {
          return {
            olderMs: performance.now() - started,
            olderRows: after.oldestDepth - before.oldestDepth,
          };
        }
        if (after.scrollTop === before.scrollTop) {
          const watched = await page.waitForFunction(
            ({ previousDepth, row }) => {
              const depths = Reflect.get(window, 'historyDepths');
              const first = document.querySelector(`[data-timeline-measurement] ${row}`);
              return (depths.get(first?.getAttribute('data-message-id')) ?? 0) > previousDepth;
            },
            { previousDepth: before.oldestDepth, row: ROW },
            { timeout: 15_000 }
          );
          await watched.dispose();
          const next = await snapshot();
          if (next.oldestDepth > before.oldestDepth) {
            return {
              olderMs: performance.now() - started,
              olderRows: next.oldestDepth - before.oldestDepth,
            };
          }
        }
        before = after;
      }
      throw new Error('No older window was appended');
    };

    let newest = ids.at(-1);
    const incoming = async (depth) => {
      const text = `Incoming benchmark ${browserName} ${name} ${depth}`;
      const started = Date.now();
      newest = await sender.send(room, text);
      const seen = await page
        .waitForFunction(
          ({ selector }) => {
            const row = document.querySelector(selector);
            if (!row) return false;
            const rect = row.getBoundingClientRect();
            const scroll = row.closest('[data-timeline-measurement]').getBoundingClientRect();
            return {
              at: Date.now(),
              inViewport: rect.bottom > scroll.top && rect.top < scroll.bottom,
            };
          },
          { selector: `[data-timeline-measurement] [data-message-id="${newest}"]` },
          { timeout: 8_000 }
        )
        .catch((error) => {
          if (error.name !== 'TimeoutError') throw error;
          return undefined;
        });
      if (!seen) return { incomingMs: null, incomingInViewport: false };
      const { at, inViewport } = await seen.jsonValue();
      await seen.dispose();
      return { incomingMs: at - started, incomingInViewport: inViewport };
    };

    console.log(JSON.stringify({ browserName, name, depth: 'initial', ...(await metrics()) }));
    for (const depth of [200, 1000, 2000]) {
      const wheelP95Ms = await scrollThrough(depth);
      const sample = await metrics();
      const arrival = await incoming(depth);
      const pageLoad = await olderPage();
      console.log(
        JSON.stringify({ browserName, name, depth, ...sample, wheelP95Ms, ...arrival, ...pageLoad })
      );
    }

    await scrollThrough(TOTAL);
    console.log(JSON.stringify({ browserName, name, depth: 'oldest', ...(await metrics()) }));
    await page.getByText('Jump to Latest', { exact: true }).click(PATIENCE);
    await timeline.locator(`[data-message-id="${newest}"]`).waitFor(PATIENCE);
    await page.waitForFunction(
      () => {
        const scroll = document.querySelector('[data-timeline-measurement]');
        return scroll && scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 5;
      },
      undefined,
      PATIENCE
    );
    console.log(JSON.stringify({ browserName, name, depth: 'latest', ...(await metrics()) }));

    // A reader one screen back while 150 messages arrive: the window stays
    // bounded.
    await wheel(viewport.height);
    await page.waitForTimeout(1_000);
    for (let index = 0; index < 150; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      newest = await sender.send(room, `Arriving ${browserName} ${name} ${index}`);
    }
    await page.waitForTimeout(3_000);
    console.log(JSON.stringify({ browserName, name, depth: 'paused+150', ...(await metrics()) }));

    // Around an old event, walking a thousand rows toward newer messages:
    // the window stays bounded. A build whose link to the event does not
    // show it says so and goes on.
    try {
      const linked = ids[200];
      await page.goto(
        `${origin}/#/home/${encodeURIComponent(room)}/${encodeURIComponent(linked)}/`
      );
      await markScroller(linked);
      await page.evaluate((events) => {
        Reflect.set(
          window,
          'historyDepths',
          new Map(events.map((id, i) => [id, events.length - i]))
        );
      }, ids);
      await page.mouse.move(viewport.x + viewport.width / 2, viewport.y + viewport.height / 2);
      const started = (await snapshot()).visibleDepth;
      const walkStart = performance.now();
      while (performance.now() - walkStart < 90_000) {
        // eslint-disable-next-line no-await-in-loop
        const position = await wheel(-viewport.height * 0.8);
        if (started - position.visibleDepth >= 1000) break;
      }
      console.log(
        JSON.stringify({ browserName, name, depth: 'context+1000', ...(await metrics()) })
      );
    } catch (error) {
      console.log(
        JSON.stringify({ browserName, name, depth: 'context+1000', error: error.message })
      );
    }
  } finally {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
  }
};

let failed = false;
for (const browserName of browserNames) {
  for (const [name, origin] of [
    ['candidate', candidate],
    ['v1.9.3', baseline],
  ]) {
    try {
      await run(browserName, name, origin);
    } catch (error) {
      failed = true;
      console.error(`${browserName} ${name}: ${error.message}`);
    }
  }
}
if (failed) process.exitCode = 1;
