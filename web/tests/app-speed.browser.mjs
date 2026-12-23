// How much the whole app does and keeps with a busy account (200 rooms more
// than the mock world has). It counts what is done, not how long it takes, so
// that a slow machine says the same as a fast one.
import assert from 'node:assert/strict';
import { isChromium, openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.APP_SPEED_TEST_BROWSER ?? 'msedge');
const base = process.env.APP_SPEED_TEST_URL ?? 'http://127.0.0.1:8099';

/** Counts what is asked of the browser, before the app's first module runs. */
const countWork = () => {
  const work = { frames: 0, timers: 0 };
  window.countedWork = work;
  // Elements stay reachable only while they are in the page.
  const watched = new Set();
  window.watchedElements = () => Array.from(watched, (one) => one.deref()).filter(Boolean);
  for (const Observer of [window.IntersectionObserver, window.ResizeObserver]) {
    const { observe } = Observer.prototype;
    Observer.prototype.observe = function counted(element, ...rest) {
      watched.add(new WeakRef(element));
      return observe.call(this, element, ...rest);
    };
  }
  const { requestAnimationFrame, setTimeout } = window;
  window.requestAnimationFrame = (run) => {
    work.frames += 1;
    return requestAnimationFrame.call(window, run);
  };
  Object.assign(window, {
    setTimeout: (...args) => {
      work.timers += 1;
      return setTimeout.apply(window, args);
    },
  });
};

const errors = [];
/** The app on one of the busy account's rooms, once its newest message shows. */
const openRoom = async (room) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('https://**', (route) => route.abort());
  await page.addInitScript(countWork);
  await page.goto(`${base}/tests/app-speed.html#/home/!busy${room}:example.org/`);
  await page.locator(`[data-message-id="$r${room}-m59"]`).waitFor();
  return page;
};
const go = async (page, room) => {
  await page.evaluate((to) => window.appSpeed.go(`/home/!busy${to}:example.org/`), room);
  await page.locator(`[data-message-id="$r${room}-m59"]`).waitFor();
};
/** Waits until streams nobody uses any more are closed, and says which are open. */
const settledStreams = async (page) => {
  await page.waitForTimeout(4000);
  return page.evaluate(() => window.appSpeed.open());
};

const people = async () => {
  const page = await openRoom(5);
  await page.getByTestId('members-drawer').locator('[data-user-id]').nth(20).waitFor();
  await page.waitForTimeout(500);
  const faces = await page.evaluate(() => {
    const watched = new Set(window.watchedElements());
    // What stands in for a picture is hidden from screen readers and has a color.
    const all = [
      ...document.querySelectorAll('[data-testid="members-drawer"] [data-user-id] [aria-hidden] *'),
    ].filter((element) => element.style.backgroundColor);
    return { all: all.length, watched: all.filter((element) => watched.has(element)).length };
  });
  assert.ok(faces.all >= 20, `the members show without a picture: ${faces.all}`);
  assert.equal(faces.watched, 0, 'nobody without a picture is measured or watched for one');
  await page.close();
  console.log('ok people without a picture cost no more than their initial');
};

const rooms = async () => {
  const page = await openRoom(1);
  await go(page, 2);
  await go(page, 1);
  const before = await settledStreams(page);
  const nodes = await page.evaluate(() => document.querySelectorAll('*').length);
  for (let room = 10; room < 40; room += 1) await go(page, room);
  await go(page, 1);
  const after = await settledStreams(page);
  assert.deepEqual(after, before, 'every stream of the rooms passed by is closed');
  const now = await page.evaluate(() => document.querySelectorAll('*').length);
  assert.ok(Math.abs(now - nodes) <= 40, `the page is as large as before: ${nodes}, ${now}`);
  await page.close();
  console.log('ok rooms passed by leave nothing open');
};

const quiet = async () => {
  const page = await openRoom(1);
  await page.waitForTimeout(7000);
  const work = await page.evaluate(async () => {
    window.appSpeed.ran();
    Object.assign(window.countedWork, { frames: 0, timers: 0 });
    await new Promise((resolve) => {
      window.setInterval(resolve, 5000);
    });
    return { ...window.countedWork, commands: window.appSpeed.ran() };
  });
  assert.ok(work.frames <= 2, `frames asked for in five seconds of nothing: ${work.frames}`);
  assert.ok(work.timers <= 5, `timers set in five seconds of nothing: ${work.timers}`);
  const commands = Object.values(work.commands).reduce((sum, count) => sum + count, 0);
  assert.ok(commands <= 1, `commands in five seconds of nothing: ${JSON.stringify(work.commands)}`);
  await page.close();
  console.log('ok nothing is done while nothing happens');
};

/** How often each component ran during `act`; Chromium alone counts it. */
const runsDuring = async (page, act) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
  await cdp.send('Profiler.takePreciseCoverage');
  await act();
  const { result } = await cdp.send('Profiler.takePreciseCoverage');
  await cdp.detach();
  const runs = new Map();
  result.forEach(({ functions }) =>
    functions.forEach(({ functionName, ranges }) =>
      runs.set(functionName, (runs.get(functionName) ?? 0) + ranges[0].count)
    )
  );
  return (name) => runs.get(name) ?? 0;
};

const memberList = async () => {
  if (!isChromium(browser)) {
    console.log('SKIP how often the rows of the member list are drawn, which Chromium counts');
    return;
  }
  const page = await openRoom(5);
  const list = page.getByTestId('members-drawer');
  await list.locator('[data-user-id]').nth(20).waitFor();
  // The names in view are asked about, and the list settles.
  await page.waitForTimeout(1500);
  const rows = await list.locator('[data-user-id]').count();

  const entered = await runsDuring(page, async () => {
    await list.locator('[data-user-id]').nth(3).hover();
    await page.waitForTimeout(300);
  });
  assert.ok(entered('MemberList') > 0, 'the list itself heard the pointer');
  assert.equal(entered('MemberItemView'), 0, 'a pointer over the list draws no row again');

  const typing = await runsDuring(page, async () => {
    const userId = await list.locator('[data-user-id]').nth(5).getAttribute('data-user-id');
    await page.evaluate((who) => window.appSpeed.typing('!busy5:example.org', [who]), userId);
    await page.waitForTimeout(300);
  });
  assert.equal(typing('MemberItemView'), 1, `of ${rows} rows, the one who types is drawn again`);
  await page.close();
  console.log('ok a change in the member list draws only the rows it is about');
};

try {
  await Promise.all([people(), rooms(), quiet(), memberList()]);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
