// The time zone setting in the real app against a real homeserver: offered
// in Settings > General only while developer tools are on, a zone picked
// there applies at once to the times beside messages and to the date lines,
// without a reload and without the rows being drawn anew, and gives a date
// entered in the search filters its meaning; it stays in effect when
// developer tools are turned off, and System brings back the system's zone.
// Nothing about it reaches the homeserver. Two messages are shown as sent on
// fixed days in March: the suite rewrites their times in what the homeserver
// answers. It needs what the `search` suite needs; see the README.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import {
  continueForNow,
  device,
  goOnUnverified,
  keepLinkPreviewsOff,
} from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and a DIRAC_TEST_ACCOUNTS entry are not set');
  process.exit(0);
}

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };
const ZONE = 'Pacific/Kiritimati'; // UTC+14 all year
// The browser's own zone: UTC, so that both sides are known.
const SYSTEM = 'UTC';
/** The two messages shown as sent on fixed days, by their text. */
// A word of this run's own: the test accounts keep the rooms of earlier runs,
// whose messages search would find too.
const WORD = `sundial${Date.now().toString(36)}`;
const ONE = `${WORD} one`;
const TWO = `${WORD} two`;
const STAMPS = {
  [ONE]: Date.UTC(2026, 2, 4, 23, 30), // 4 March 23:30 UTC, 5 March 13:30 at UTC+14
  [TWO]: Date.UTC(2026, 2, 5, 0, 30), // 5 March 00:30 UTC, 5 March 14:30 at UTC+14
};
const NOW_TEXT = `${WORD} three`;

const errors = [];
/** What the app sent the homeserver: none of it may name the zone. */
const sent = [];
const step = (what, seen) => console.log(`ok ${what}${seen ? ` ${JSON.stringify(seen)}` : ''}`);

/** Gives the stamped messages their fixed times, wherever an answer holds them. */
const restamp = (value) => {
  if (Array.isArray(value)) {
    value.forEach(restamp);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const body = value.content?.body;
  if (typeof value.origin_server_ts === 'number' && typeof body === 'string' && body in STAMPS) {
    // eslint-disable-next-line no-param-reassign
    value.origin_server_ts = STAMPS[body];
  }
  Object.values(value).forEach(restamp);
};

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const roomId = await me.createRoom({ name: 'Sundial', preset: 'public_chat' });
  const one = await me.send(roomId, ONE);
  const two = await me.send(roomId, TWO);
  const three = await me.send(roomId, NOW_TEXT);

  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    timezoneId: SYSTEM,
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
  // The backend in a dedicated worker, whose requests the browser lets the
  // suite see; a shared worker's it does not.
  await context.addInitScript(() => {
    delete window.SharedWorker;
  });
  await context.route('**/_matrix/**', async (route) => {
    const request = route.request();
    sent.push(
      `${request.method()} ${request.url()} ${JSON.stringify(await request.allHeaders())} ${
        request.postData() ?? ''
      }`
    );
    if (request.url().includes('/media/')) {
      await route.continue();
      return;
    }
    // Sync waits for news longer than a fetch's default 30 seconds.
    const response = await route.fetch({ timeout: 0 }).catch(() => undefined);
    if (!response) {
      await route.abort().catch(() => undefined);
      return;
    }
    const text = await response.text();
    if (!Object.keys(STAMPS).some((body) => text.includes(body))) {
      await route.fulfill({ response, body: text }).catch(() => undefined);
      return;
    }
    const json = JSON.parse(text);
    restamp(json);
    await route.fulfill({ response, json }).catch(() => undefined);
  });
  const p = await context.newPage();
  await keepLinkPreviewsOff(p);
  await goOnUnverified(p);
  p.on('pageerror', (error) => errors.push(error.message));
  await p.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await p.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await p.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await p.getByRole('button', { name: 'Login', exact: true }).click();
  await p.getByTestId('account-tab').waitFor(PATIENCE);
  await p
    .getByTestId('verify-later')
    .waitFor({ timeout: 20_000 })
    .then(() => continueForNow(p, PATIENCE))
    .catch(() => {});

  const openRoom = async () => {
    await p.evaluate((id) => {
      window.location.hash = `#/home/${encodeURIComponent(id)}/`;
    }, roomId);
    await p.locator(`[data-message-id="${three}"]`).waitFor(PATIENCE);
  };
  const timeOf = (eventId) => p.locator(`[data-message-id="${eventId}"] time`).first().innerText();
  /** The timeline from the first stamped message down: messages and date lines, in order. */
  const sequence = () =>
    p.evaluate(
      (ids) => {
        const marks = [
          ...document.querySelectorAll('[data-testid="day-divider"], [data-message-id]'),
        ]
          .filter(
            (element) =>
              element.getAttribute('data-testid') === 'day-divider' ||
              ids.includes(element.getAttribute('data-message-id'))
          )
          .map((element) => ({
            top: element.getBoundingClientRect().top,
            mark:
              element.getAttribute('data-testid') === 'day-divider'
                ? `line ${element.textContent}`
                : ids.indexOf(element.getAttribute('data-message-id')),
          }))
          .sort((a, b) => a.top - b.top)
          .map(({ mark }) => mark)
          // A row may carry its event's ID more than once.
          .filter((mark, index, all) => typeof mark === 'string' || all.indexOf(mark) === index);
        // The line above the first message and everything after it.
        const first = marks.indexOf(0);
        return marks.slice(Math.max(0, first - 1));
      },
      [one, two, three]
    );
  const expectTimeline = async (what, times, lines) => {
    await p
      .waitForFunction(
        ([id, want]) =>
          document.querySelector(`[data-message-id="${id}"] time`)?.textContent === want,
        [one, times[0]],
        PATIENCE
      )
      .catch(() => undefined);
    assert.deepEqual(
      [await timeOf(one), await timeOf(two)],
      times,
      `${what}: the times beside the messages`
    );
    assert.deepEqual(await sequence(), lines, `${what}: the date lines`);
  };

  // In the system's zone, UTC: the two messages fall on two days.
  await openRoom();
  const systemTimeline = [
    ['4 Mar 2026 11:30 PM', '5 Mar 2026 12:30 AM'],
    ['line 4 Mar 2026', 0, 'line 5 Mar 2026', 1, 'line Today', 2],
  ];
  await expectTimeline('system', ...systemTimeline);
  step('system zone: times and date lines');

  // Settings > General: no time zone while developer tools are off.
  const menu = (name) => p.getByRole('button', { name, exact: true });
  const tile = (title) => p.getByText(title, { exact: true }).locator('xpath=../..');
  const zoneButton = p.getByTestId('time-zone-button');
  await p.getByTestId('account-tab').click();
  await tile('24-Hour Time Format').waitFor(PATIENCE);
  assert.equal(await zoneButton.count(), 0, 'offered with developer tools off');
  const devTools = async (on) => {
    await menu('Developer Tools').click();
    const toggle = p.getByRole('switch', { name: 'Enable Developer Tools' });
    await toggle.waitFor(PATIENCE);
    if ((await toggle.getAttribute('aria-checked')) !== String(on)) await toggle.click();
    assert.equal(await toggle.getAttribute('aria-checked'), String(on));
    await menu('General').click();
    await tile('24-Hour Time Format').waitFor(PATIENCE);
  };
  await devTools(true);
  await zoneButton.waitFor(PATIENCE);
  assert.equal(await zoneButton.innerText(), 'System');
  // The menu: System first, then every zone with its offset, found by name.
  await zoneButton.click();
  const systemItem = p.locator('[data-time-zone=""]');
  await systemItem.waitFor(PATIENCE);
  assert.match(await systemItem.innerText(), /^System/);
  const zoneCount = await p.locator('[data-time-zone]').count();
  assert.ok(zoneCount > 50, `${zoneCount} zones offered`);
  await p.locator('input[name="timeZoneQueryInput"]').fill('kiritimati');
  const zoneItem = p.locator(`[data-time-zone="${ZONE}"]`);
  await zoneItem.waitFor(PATIENCE);
  assert.match(await zoneItem.innerText(), /UTC\+14:00/);
  assert.equal(await p.locator('[data-time-zone]').count(), 1, 'one zone matches');
  await zoneItem.click();
  await p
    .locator('[data-time-zone]')
    .first()
    .waitFor({ state: 'detached', ...PATIENCE });
  assert.equal(await zoneButton.innerText(), ZONE);
  const stored = await p.evaluate(() => JSON.parse(localStorage.getItem('settings') ?? '{}'));
  assert.equal(stored.timeZone, ZONE);
  step('developer tools on: the zone picked', { zones: zoneCount });

  // Back in the room, no reload: the times are UTC+14's, both messages on
  // 5 March, under one line; the rows are the same elements as before.
  await p.keyboard.press('Escape');
  await openRoom();
  await expectTimeline(
    'UTC+14 after a visit',
    ['5 Mar 2026 01:30 PM', '5 Mar 2026 02:30 PM'],
    ['line 5 Mar 2026', 0, 1, 'line Today', 2]
  );
  const rowBefore = await p.locator(`[data-message-id="${one}"] time`).first().elementHandle();

  // Changed while the room is on screen (another tab's change, as storage
  // tells it): the same row elements show the new times.
  const setZoneElsewhere = (zone) =>
    p.evaluate((value) => {
      const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
      const next = JSON.stringify({ ...settings, timeZone: value });
      const old = localStorage.getItem('settings');
      localStorage.setItem('settings', next);
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'settings', oldValue: old, newValue: next })
      );
    }, zone);
  await setZoneElsewhere('');
  await expectTimeline('system again, on screen', ...systemTimeline);
  await setZoneElsewhere(ZONE);
  await expectTimeline(
    'UTC+14 again, on screen',
    ['5 Mar 2026 01:30 PM', '5 Mar 2026 02:30 PM'],
    ['line 5 Mar 2026', 0, 1, 'line Today', 2]
  );
  assert.equal(
    await rowBefore.evaluate((element) => element.isConnected),
    true,
    'the time beside the message was drawn anew'
  );
  step('times and date lines follow at once, rows kept');

  // A date entered in the search filters is UTC+14's: after 5 March 00:00
  // there is 4 March 10:00 UTC, before both stamped messages.
  const column = p.getByTestId('search-column');
  const bar = () => p.getByRole('textbox', { name: 'Search messages' }).first();
  const membersButton = p.getByRole('button', { name: 'Members', exact: true });
  if ((await p.getByTestId('members-drawer').count()) === 0) await membersButton.click();
  const searchAfter = async (entered) => {
    await bar().click();
    await bar().fill(WORD);
    await bar().press('Enter');
    await column.waitFor(PATIENCE);
    await bar().click();
    const filters = p.getByTestId('header-search-filters');
    await filters.waitFor(PATIENCE);
    await filters.getByText('After a date', { exact: true }).click();
    const input = p.locator('input[type="datetime-local"]');
    await input.waitFor(PATIENCE);
    await input.fill(entered);
    await p.getByRole('button', { name: 'Save', exact: true }).click();
    await p.waitForFunction(
      () => new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('afterTs'),
      undefined,
      PATIENCE
    );
    const hash = await p.evaluate(() => window.location.hash);
    return Number(new URLSearchParams(hash.split('?')[1] ?? '').get('afterTs'));
  };
  const rowsShown = async (want) => {
    const ids = () =>
      column
        .locator('[data-testid="search-result"]')
        .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-event-id')).sort());
    await p
      .waitForFunction(
        (expected) =>
          JSON.stringify(
            [
              ...document.querySelectorAll(
                '[data-testid="search-column"] [data-testid="search-result"]'
              ),
            ]
              .map((row) => row.getAttribute('data-event-id'))
              .sort()
          ) === JSON.stringify(expected),
        [...want].sort(),
        { timeout: 90_000 }
      )
      .catch(() => undefined);
    assert.deepEqual(await ids(), [...want].sort());
  };
  const closeSearch = async () => {
    await p.evaluate((id) => {
      window.location.hash = `#/home/${encodeURIComponent(id)}/`;
    }, roomId);
    await column.waitFor({ state: 'detached', ...PATIENCE });
  };
  await openRoom();
  const zonedAfter = await searchAfter('2026-03-05T00:00');
  assert.equal(zonedAfter, Date.UTC(2026, 2, 4, 10, 0), 'the date entered, at UTC+14');
  // The bar's menu names the date as the zone has it.
  await bar().click();
  await p
    .getByTestId('header-search-filters')
    .getByText('After Mar 5', { exact: true })
    .waitFor(PATIENCE);
  await p.keyboard.press('Escape');
  await rowsShown([one, two, three]);
  await closeSearch();
  step('search: a date entered is the zone’s', { afterTs: zonedAfter });

  // Developer tools off: the setting is not offered, and still applies.
  await p.getByTestId('account-tab').click();
  await tile('24-Hour Time Format').waitFor(PATIENCE);
  await devTools(false);
  assert.equal(await zoneButton.count(), 0, 'offered with developer tools off');
  await p.keyboard.press('Escape');
  await openRoom();
  await expectTimeline(
    'UTC+14, developer tools off',
    ['5 Mar 2026 01:30 PM', '5 Mar 2026 02:30 PM'],
    ['line 5 Mar 2026', 0, 1, 'line Today', 2]
  );
  step('developer tools off: still in effect');

  // On again, System: the system's zone again, everywhere.
  await p.getByTestId('account-tab').click();
  await tile('24-Hour Time Format').waitFor(PATIENCE);
  await devTools(true);
  await zoneButton.click();
  await p.locator('[data-time-zone=""]').click();
  await p
    .locator('[data-time-zone]')
    .first()
    .waitFor({ state: 'detached', ...PATIENCE });
  assert.equal(await zoneButton.innerText(), 'System');
  await p.keyboard.press('Escape');
  await openRoom();
  await expectTimeline('system after System', ...systemTimeline);
  const systemAfter = await searchAfter('2026-03-05T00:00');
  assert.equal(systemAfter, Date.UTC(2026, 2, 5, 0, 0), 'the date entered, in UTC');
  await rowsShown([two, three]);
  await closeSearch();
  step('System: the system zone again, search included', { afterTs: systemAfter });

  // Nothing about the zone went to the homeserver.
  const told = sent.filter((line) => /kiritimati|timeZone|time_zone/i.test(line));
  assert.deepEqual(told, [], 'the zone was sent to the homeserver');
  step('the homeserver was told nothing', { requests: sent.length });

  assert.deepEqual(errors, []);
  await context.close();
};

let failed = false;
try {
  await run();
  console.log(JSON.stringify({ browser: browserName, timeZone: true }));
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await browser.close();
}
if (failed) process.exit(1);
