// A request to verify from another device of the account comes up wherever
// the user is in the app: each place is opened, the request is sent while the
// user is there, has to come up, and is taken back before the next one.
//
// Another Dirac, verified, asks from its settings. With V193_TEST_URL, the
// address of a served v1.9.3 web build, v1.9.3 asks too: its requests come
// from matrix-js-sdk. With DIRAC_TEST_RTC_FOCUS, the address of a JWT
// service of a LiveKit SFU, the request also comes while the user is in a
// call (in Chromium, which has a stand-in for the microphone).
// It needs what the `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { allowCalls, continueForNow, device, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { startRtcProxy } from './support/rtcProxy.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const v193 = process.env.V193_TEST_URL;
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 4) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and four DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
const calls = Boolean(focus) && browserName !== 'firefox' && browserName !== 'webkit';
const args = calls
  ? ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
  : undefined;
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true, args })
  : await chromium.launch({ channel: browserName, headless: true, args });
// Offers the test's JWT service for calls, and passes the rest on.
const rtc = calls ? await startRtcProxy({ homeserver, focus, port: 0 }) : undefined;
const appHomeserver = rtc ? `http://127.0.0.1:${rtc.port}` : homeserver;
const shots = process.env.ROOM_TEST_SCREENSHOT;
const PATIENCE = { timeout: 60_000 };
/** How long a request may take to come up. */
const ARRIVAL = { timeout: 20_000 };
const WIDE = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 780 };

const open = async (address, { user, password }, config) => {
  const context = await browser.newContext({
    viewport: WIDE,
    permissions: calls ? ['microphone', 'camera'] : [],
  });
  if (config) {
    await context.route('**/config.json', (route) =>
      route.fulfill({
        json: {
          defaultHomeserver: 0,
          homeserverList: [appHomeserver],
          allowCustomHomeservers: false,
          hashRouter: { enabled: true, basename: '/' },
        },
      })
    );
  }
  const page = await context.newPage();
  page.on('pageerror', (error) => console.log(`page error: ${error.message}`));
  if (config) await keepLinkPreviewsOff(page);
  const server = config ? appHomeserver : homeserver;
  await page.goto(`${address}/#/login/${encodeURIComponent(server)}/`);
  await page.locator('input[name="usernameInput"]').fill(user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  return page;
};

/** Signs another account in beside the one of the page, which shows it then. */
const addAccount = async (page, { user, password }) => {
  await page.getByTestId('add-account-tab').click(PATIENCE);
  const dialog = page.getByTestId('add-account');
  await dialog.locator('input[name="usernameInput"]').fill(user, PATIENCE);
  await dialog.locator('input[name="passwordInput"]').fill(password, PATIENCE);
  await dialog.getByRole('button', { name: 'Login', exact: true }).click(PATIENCE);
  await dialog.waitFor({ state: 'detached', ...PATIENCE });
  await page.waitForFunction(
    (localpart) => document.documentElement.dataset.account?.startsWith(`@${localpart}:`),
    user,
    PATIENCE
  );
};

const dialogOf = (page) => page.getByTestId('verification-dialog');

/** A verified Dirac that asks the receiver from its settings. */
const diracSender = async (account) => {
  const page = await open(base, account, true);
  await page.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);
  await page.getByTestId('recovery-tab').click();
  const setup = page.getByTestId('recovery-dialog');
  await setup.getByRole('button', { name: 'Continue' }).click();
  await setup.getByRole('button', { name: 'Download', exact: true }).click(PATIENCE);
  await setup.getByRole('button', { name: 'I Have Saved It' }).click(PATIENCE);
  await setup.waitFor({ state: 'detached', ...PATIENCE });
  return {
    name: 'Dirac',
    ask: async (deviceId) => {
      if (!(await page.getByTestId('other-devices').count())) {
        await page.getByTestId('account-tab').click();
        await page.getByRole('button', { name: 'Devices', exact: true }).click();
      }
      const row = page.locator(`[data-device-id="${deviceId}"]`);
      await row.getByTestId('verify-device').click(PATIENCE);
      await dialogOf(page).waitFor(PATIENCE);
    },
    takeBack: async () => {
      await dialogOf(page).getByRole('button', { name: 'Cancel', exact: true }).click();
      await dialogOf(page).waitFor({ state: 'detached', ...PATIENCE });
    },
    close: () => page.context().close(),
  };
};

/** The same with v1.9.3. The receiver is the only device it offers to verify. */
const v193Sender = async (account) => {
  const page = await open(v193, account, false);
  await page.waitForURL(/#\/(home|direct)/, PATIENCE);
  // The account's tab, the last of the sidebar, is named by its initial.
  await page.getByRole('button', { name: account.user[0], exact: true }).last().click(PATIENCE);
  await page.getByRole('button', { name: 'Devices', exact: true }).click(PATIENCE);
  await page.getByRole('button', { name: 'Enable', exact: true }).click(PATIENCE);
  await page.getByRole('button', { name: 'Continue', exact: true }).click(PATIENCE);
  const key = page.getByText('Store the Recovery Key', { exact: false });
  const secret = page.locator('input[type="password"]:not([name="passphraseInput"])');
  await key.or(secret).first().waitFor(PATIENCE);
  if (await secret.count()) {
    await secret.last().fill(account.password);
    await page.keyboard.press('Enter');
  }
  await key.waitFor(PATIENCE);
  await page
    .getByText('Setup Device Verification')
    .locator('xpath=../..')
    .getByRole('button')
    .click();
  const heading = page
    .locator('header')
    .filter({ has: page.getByText('Device Verification', { exact: true }) });
  return {
    name: 'v1.9.3',
    ask: async () => {
      await page.getByRole('button', { name: 'Verify', exact: true }).click(PATIENCE);
      await heading.waitFor(PATIENCE);
    },
    takeBack: async () => {
      await heading.getByRole('button').click();
      await heading.waitFor({ state: 'detached', ...PATIENCE });
    },
    close: () => page.context().close(),
  };
};

const failures = [];
/** A room in a space, with a message and a thread, and a direct chat. */
const furnish = async (outside) => {
  const room = await outside.createRoom({ name: 'Harbor', preset: 'private_chat' });
  const first = await outside.send(room, 'The boats are in');
  await outside.sendEvent(room, 'm.room.message', {
    msgtype: 'm.text',
    body: 'All of them',
    'm.relates_to': { rel_type: 'm.thread', event_id: first },
  });
  const space = await outside.createRoom({ name: 'Quay', creation_content: { type: 'm.space' } });
  await outside.setState(space, 'm.space.child', room, { via: [outside.server] });
  await outside.setAccountData('in.cinny.spaces', { sidebar: [space] });
  const direct = await outside.createRoom({ preset: 'trusted_private_chat', is_direct: true });
  await outside.setAccountData('m.direct', { [`@nobody:${outside.server}`]: [direct] });
  return { room, first, space, direct };
};

const run = async (makeSender, account, otherAccount) => {
  const outside = await device(homeserver, account);
  const { room, first, space, direct } = await furnish(outside);

  const sender = await makeSender(account);
  const devices = async () => (await outside.get('/devices')).devices.map((one) => one.device_id);
  const before = await devices();
  const page = await open(base, account, true);
  await continueForNow(page, PATIENCE);
  const target = (await devices()).find((one) => !before.includes(one));

  const at = (hash) => async () => {
    await page.evaluate((next) => {
      window.location.hash = next;
    }, hash);
  };
  const id = encodeURIComponent;
  const timeline = () => page.getByTestId('timeline').first().waitFor(PATIENCE);
  const settings = async () => {
    await page.getByTestId('account-tab').click();
    await page.getByRole('button', { name: 'Devices', exact: true }).waitFor(PATIENCE);
  };
  const writing = async () => {
    await timeline();
    const composer = page.locator('[data-editable-name="RoomInput"]');
    await composer.click(PATIENCE);
    await page.keyboard.type('Half a sen');
  };
  const thread = async () => {
    await timeline();
    await page.locator(`[data-thread-root="${first}"]`).first().click(PATIENCE);
    await page.getByTestId('thread-header').waitFor(PATIENCE);
  };
  const places = [
    ['a room in a space', at(`#/${id(space)}/${id(room)}/`), timeline],
    ['a space with no room', at(`#/${id(space)}/lobby/`)],
    ['Home', at('#/home/')],
    ['a room in Home', at(`#/home/${id(room)}/`), timeline],
    ['a room, writing', at(`#/${id(space)}/${id(room)}/`), writing],
    ['a thread', at(`#/${id(space)}/${id(room)}/`), thread],
    ['a room at a message', at(`#/${id(space)}/${id(room)}/${id(first)}/`), timeline],
    ['a direct chat', at(`#/home/${id(direct)}/`), timeline],
    ['notifications', at('#/home/notifications/')],
    ['invitations', at('#/home/invites/')],
    ['message search', at('#/home/search/')],
    ['explore', at('#/explore/featured/')],
    ['creating a space', at('#/create')],
    ['Settings over a room', at(`#/${id(space)}/${id(room)}/`), settings],
  ];
  const check = async (place, go, ready, size, names) => {
    const where = `${sender.name} asks, ${size === PHONE ? 'phone, ' : ''}${place}`;
    try {
      await page.setViewportSize(size);
      await go();
      if (ready) await ready();
      await sender.ask(target);
      const asked = Date.now();
      const came = await dialogOf(page)
        .getByRole('button', { name: 'Accept', exact: true })
        // In front of everything else: where a press would reach it.
        .click({ trial: true, ...ARRIVAL })
        .then(
          () => true,
          () => false
        );
      console.log(`${came ? 'ok  ' : 'FAIL'} ${where} (${Date.now() - asked} ms)`);
      if (!came) failures.push(where);
      else if (names) {
        const named = await page.getByTestId('verification-account').innerText({ timeout: 5_000 });
        assert.ok(named.includes(names), 'the request says which account it is for');
      }
      if (shots) {
        await page.screenshot({ path: `${shots}/${where.replace(/[^\w.]+/g, '-')}.png` });
      }
      await sender.takeBack();
      if (came) {
        await dialogOf(page).getByText('was canceled').waitFor(PATIENCE);
        await dialogOf(page).getByText('Close', { exact: true }).click();
      }
      await dialogOf(page).waitFor({ state: 'detached', ...PATIENCE });
      if (place.startsWith('Settings')) await page.keyboard.press('Escape');
    } catch (error) {
      console.log(`FAIL ${where}: ${error.message.split('\n').slice(0, 14).join(' | ')}`);
      failures.push(where);
    }
  };
  for (const [place, go, ready] of places) {
    // eslint-disable-next-line no-await-in-loop
    await check(place, go, ready, WIDE);
  }
  for (const [place, go, ready] of places.slice(0, 3)) {
    // eslint-disable-next-line no-await-in-loop
    await check(place, go, ready, PHONE);
  }

  // In a call, with its room in front, behind another page, and on a phone.
  if (calls) {
    await allowCalls(outside, room);
    const inCall = async () => {
      const call = page.locator('iframe[title="Call Embed"]');
      if (!(await call.count())) {
        await timeline();
        await page.getByTestId('room-call').click(PATIENCE);
        await call.waitFor({ state: 'attached', ...PATIENCE });
      }
      // Only someone who joined can hang up.
      await page
        .frameLocator('iframe[title="Call Embed"]')
        .getByTestId('incall_leave')
        .waitFor({ state: 'attached', ...PATIENCE });
    };
    for (const [place, go, size] of [
      ['in a call', at(`#/${id(space)}/${id(room)}/`), WIDE],
      ['in a call, at Home', at('#/home/'), WIDE],
      ['in a call', at(`#/${id(space)}/${id(room)}/`), PHONE],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await check(place, go, inCall, size);
    }
    await page.setViewportSize(WIDE);
    await page.reload();
    await page.getByTestId('account-tab').waitFor(PATIENCE);
  }

  // Another account is open: the request is for the one behind it.
  const other = await device(homeserver, otherAccount);
  const its = await furnish(other);
  await page.setViewportSize(WIDE);
  await at('#/home/')();
  await addAccount(page, otherAccount);
  await continueForNow(page, { timeout: 15_000 }).catch(() => undefined);
  const elsewhere = [
    [
      "another account's room in a space",
      at(`#/${id(its.space)}/${id(its.room)}/`),
      () => page.locator(`[data-message-id="${its.first}"]`).first().waitFor(PATIENCE),
    ],
    ["another account's Home", at('#/home/')],
    ["another account's Settings", at('#/home/'), settings],
  ];
  for (const size of [WIDE, PHONE]) {
    // A phone shows no account tab beside a page.
    const there = size === PHONE ? elsewhere.slice(0, 2) : elsewhere;
    for (const [place, go, ready] of there) {
      // eslint-disable-next-line no-await-in-loop
      await check(place, go, ready, size, outside.userId);
    }
  }
  await sender.close();
  await page.context().close();
};

try {
  if (v193) await run(v193Sender, accounts[1], accounts[3]);
  if (process.env.ROUTES_ONLY !== 'v193') await run(diracSender, accounts[0], accounts[2]);
  assert.deepEqual(failures, [], 'the request came up everywhere');
  console.log('verification-routes: ok');
} finally {
  await browser.close();
  rtc?.close();
}
