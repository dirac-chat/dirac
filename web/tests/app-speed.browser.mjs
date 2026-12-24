// How much the whole app does and keeps with a busy account (200 rooms more
// than the mock world has). It counts what is done, not how long it takes, so
// that a slow machine says the same as a fast one.
import assert from 'node:assert/strict';
import { isChromium, openHarnessBrowser } from './support/harnessBrowser.mjs';
import { pictureOf } from './support/mockPictures.mjs';

const browser = await openHarnessBrowser(process.env.APP_SPEED_TEST_BROWSER ?? 'msedge');
const base = process.env.APP_SPEED_TEST_URL ?? 'http://127.0.0.1:8099';

/** Counts what is asked of the browser, before the app's first module runs. */
const countWork = () => {
  const work = { frames: 0, timers: 0, held: 0 };
  window.countedWork = work;
  // Elements stay reachable only while they are in the page.
  const watched = new Set();
  window.watchedElements = () => Array.from(watched, (one) => one.deref()).filter(Boolean);
  [window.IntersectionObserver, window.ResizeObserver].forEach((Observer) => {
    const { observe } = Observer.prototype;
    Object.assign(Observer.prototype, {
      observe(element, ...rest) {
        watched.add(new WeakRef(element));
        return observe.call(this, element, ...rest);
      },
    });
  });
  const { requestAnimationFrame, setTimeout } = window;
  window.requestAnimationFrame = (run) => {
    work.frames += 1;
    return requestAnimationFrame.call(window, run);
  };
  Object.assign(window, {
    setTimeout: (...args) => {
      work.timers += 1;
      // React waits with what it has drawn, so that a fallback shows for a while.
      if (/completeRootWhenReady/.test(args[0]?.name)) work.held += 1;
      return setTimeout.apply(window, args);
    },
  });
};

const errors = [];
/** The app on one of the busy account's rooms, once its newest message shows. */
const openRoom = async (room) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route(/^https:/, (route) => route.abort());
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
  // One room after the other, as somebody goes through them.
  // eslint-disable-next-line no-await-in-loop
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

const opening = async () => {
  const page = await openRoom(1);
  const held = () => page.evaluate(() => window.countedWork.held);
  assert.equal(await held(), 0, 'nothing of the start is held back');
  await page
    .getByRole('button', { name: /^Settings/ })
    .first()
    .click();
  await page.getByTestId('settings').locator('input').first().waitFor();
  assert.equal(await held(), 0, 'the settings show as soon as they are loaded');
  await page.keyboard.press('Escape');
  await page.getByTestId('settings').waitFor({ state: 'detached' });

  const search = page.getByRole('textbox', { name: 'Search messages' }).first();
  await search.click();
  await page.getByTestId('header-search-filters').waitFor();
  assert.equal(await held(), 0, 'what a search can look for shows as soon as it is loaded');
  await search.fill('hello');
  await search.press('Enter');
  await page.getByTestId('search-column').waitFor();
  assert.equal(await held(), 0, 'the search shows as soon as it is loaded');
  await page.close();
  console.log('ok what loads at its first opening shows as soon as it is there');
};

const openingInRoom = async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (error) => errors.push(error.message));
  const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
  await page.route(/^https:/, (route) => {
    const id = new URL(route.request().url()).pathname.split('/').pop();
    return route.fulfill({ headers, contentType: 'image/png', body: pictureOf(id) });
  });
  await page.addInitScript(countWork);
  await page.goto(`${base}/tests/app-speed.html#/!field-notes:example.org/!general:example.org/`);
  await page.getByText('Yes, I will be there from seven.').first().waitFor();
  const picture = page.locator('[alt="marsh.png"]').first();
  const held = () => page.evaluate(() => window.countedWork.held);
  const before = await held();

  await page.getByRole('button', { name: 'Emoji', exact: true }).click();
  await page.getByPlaceholder('Search').last().waitFor();
  assert.equal(await held(), before, 'the emoji board shows as soon as it is loaded');
  await page.keyboard.press('Escape');

  await page.locator('[data-editable-name="RoomInput"]').click();
  await page.keyboard.type(':avo');
  await page.getByText(':avocado:').first().waitFor();
  assert.equal(await held(), before, 'the emoji offered show as soon as they are loaded');
  await page.keyboard.press('Escape');

  await picture.click();
  await page.getByRole('button', { name: 'Zoom In' }).waitFor();
  assert.equal(await held(), before, 'the picture viewer shows as soon as it is loaded');
  await page.close();
  console.log('ok what loads at its first opening in a room shows as soon as it is there');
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

const behind = async () => {
  if (!isChromium(browser)) {
    console.log('SKIP how often the messages under the settings are drawn, which Chromium counts');
    return;
  }
  const page = await openRoom(1);
  const press = () =>
    page
      .getByRole('button', { name: /^Settings/ })
      .first()
      .click();
  const settings = page.getByTestId('settings');
  // The first time also loads them.
  await press();
  await settings.locator('input').first().waitFor();
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'detached' });
  await page.waitForTimeout(1000);

  const over = await runsDuring(page, async () => {
    await press();
    await settings.locator('input').first().waitFor();
    await page.waitForTimeout(300);
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });
    await page.waitForTimeout(300);
  });
  assert.ok(over('SettingsLayer') > 0, 'the settings opened and closed');
  assert.equal(over('TimelineRowInner'), 0, 'no message is drawn again for it');
  await page.close();
  console.log('ok the settings open and close over the messages without drawing them again');
};

try {
  const checks = [people, rooms, quiet, memberList, opening, openingInRoom, behind];
  await Promise.all(checks.map((check) => check()));
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
