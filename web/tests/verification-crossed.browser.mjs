// Two devices of one account start comparing emoji at the same moment, in the
// real app against a real homeserver: neither device's start reaches the
// other before both were sent. Whichever start counts (the specification has
// the one of the smaller device ID count), both devices show the same emoji
// and the verification goes through; and where one side cancels or says that
// the emoji differ, the other hears it.
// With `ELEMENT_TEST_URL`, the address of an Element Web, the same with
// Element as the other device.
// It needs what the `app` suite needs, and Chromium, whose camera can be
// played; see the README.

/* eslint-disable no-await-in-loop, no-restricted-syntax */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { cameraFilm } from './support/cameraFilm.mjs';
import { matrixProxy } from './support/matrixProxy.mjs';
import { eventually, keepLinkPreviewsOff, signInPrompt } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const element = process.env.ELEMENT_TEST_URL;
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
if (browserName === 'firefox' || browserName === 'webkit') {
  console.log('skipped: only Chromium has a camera to play');
  process.exit(0);
}

const PATIENCE = { timeout: 60_000 };
const browser = await chromium.launch({
  headless: true,
  args: cameraFilm().args,
  ...(browserName === 'chromium' ? {} : { channel: browserName }),
});

/**
 * The starts of the round under way, each held until both devices sent
 * theirs. `late` keeps the one of that device back for longer.
 */
let round;
const crossStarts = (late) => {
  round = { late, held: [], sent: [] };
  return round;
};
const sentSoFar = () => round?.sent.join(', ');
/** Which device an access token is of. */
const deviceOf = new Map();
const proxy = await matrixProxy(homeserver, async (method, url, headers) => {
  if (method !== 'PUT' || !url.pathname.includes('/sendToDevice/m.key.verification.')) {
    return undefined;
  }
  const kind = url.pathname.split('/sendToDevice/m.key.verification.')[1].split('/')[0];
  const from = deviceOf.get(headers.authorization) ?? 'unknown';
  round?.sent.push(`${from} ${kind}`);
  if (kind !== 'start' || !round) return undefined;
  const { late, held } = round;
  await new Promise((resolve) => {
    held.push({ from, resolve });
    if (held.length < 2) return;
    held.forEach((start) => setTimeout(start.resolve, start.from === late ? 2_000 : 0));
  });
  return undefined;
});

const errors = [];
const pages = [];

/** Gives the device that signs in from `context` its ID. */
const signInAs = (context, deviceId) =>
  context.route(
    (url) => /\/_matrix\/client\/[^/]+\/login$/.test(url.pathname),
    async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      const response = await route.fetch({
        postData: { ...route.request().postDataJSON(), device_id: deviceId },
      });
      const session = await response.json();
      // Element goes on with the homeserver this names, past the proxy.
      delete session.well_known;
      deviceOf.set(`Bearer ${session.access_token}`, session.device_id);
      await route.fulfill({ response, json: session });
    }
  );

/** A device of the account with the device ID given, in a browser of its own. */
const newDevice = async (deviceId, { camera = false, account = accounts[0] } = {}) => {
  const context = await browser.newContext();
  if (camera) await context.grantPermissions(['camera'], { origin: base });
  // The routes below see the requests of a dedicated worker only.
  await context.addInitScript(() => {
    delete window.SharedWorker;
  });
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [proxy.url],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  await signInAs(context, deviceId);
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  page.on('pageerror', (error) => errors.push(error.message));
  pages.push(page);
  await page.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  return page;
};

/** Element Web as the device of the account with the device ID given. */
const newElement = async (deviceId) => {
  const context = await browser.newContext();
  await context.route('**/config*.json*', async (route) => {
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const config = await response.json();
    config.default_server_config['m.homeserver'].base_url = proxy.url;
    await route.fulfill({ response, json: config });
  });
  await signInAs(context, deviceId);
  const page = await context.newPage();
  pages.push(page);
  await page.goto(`${element}/#/login`);
  await page.locator('input[name="username"]').fill(accounts[1].user, PATIENCE);
  await page.locator('input[name="password"]').fill(accounts[1].password);
  await page.locator('input[type="submit"], button[type="submit"]').first().click();
  await page.getByText('Welcome dirac-test', { exact: false }).waitFor(PATIENCE);
  return page;
};

const dialogOf = (page) => page.getByTestId('verification-dialog');
const inPhase = (page, phase) =>
  page.locator(`[data-testid="verification-dialog"][data-phase="${phase}"]`);
// The last of them: "Close" is also the name of the dialog's own cross.
const press = (page, name) =>
  dialogOf(page).getByRole('button', { name, exact: true }).last().click(PATIENCE);
const emojis = (page) => page.getByTestId('verification-emojis').innerText(PATIENCE);

/** The new device asks from its sign-in's prompt, and the first accepts. */
const askFirst = async (from, first) => {
  await signInPrompt(from).getByRole('button', { name: 'Use Another Device' }).click(PATIENCE);
  await inPhase(from, 'requested').waitFor(PATIENCE);
  await eventually(async () => {
    const arrived = await inPhase(first, 'requested')
      .waitFor({ timeout: 8_000 })
      .then(
        () => true,
        () => false
      );
    // The first may not have heard of the new device yet.
    if (!arrived) await press(from, 'Ask Again');
    return arrived;
  }, PATIENCE);
  await press(first, 'Accept');
};

const FIRST = 'MMMMMMMMMM';
const SMALLER = 'AAAAAAAA';
const LARGER = 'ZZZZZZZZ';

const run = async () => {
  // The first device gives the account its identity.
  const first = await newDevice(FIRST);
  await first.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);

  // [the new device's ID, whose start is late, how it ends, who ends it]
  const rounds = [
    [`${SMALLER}1`, undefined, 'They Match'],
    [`${LARGER}1`, undefined, 'They Match'],
    // The start that does not count is still on its way when the other one
    // arrives.
    [`${SMALLER}2`, FIRST, 'They Match'],
    [`${LARGER}2`, `${LARGER}2`, 'They Match'],
    [`${SMALLER}3`, undefined, 'Cancel', 'new'],
    [`${LARGER}3`, undefined, 'Cancel', 'first'],
    [`${LARGER}4`, undefined, 'They Do Not Match', 'new'],
    [`${SMALLER}4`, undefined, 'They Do Not Match', 'first'],
  ];
  for (const [deviceId, late, end, who] of rounds) {
    const other = await newDevice(deviceId, { camera: true });
    await askFirst(other, first);
    // A code can be shown and scanned, so the users pick how to compare.
    const choices = [first, other].map((page) =>
      inPhase(page, 'ready').getByTestId('verification-emoji')
    );
    for (const choice of choices) await choice.waitFor(PATIENCE);
    const { held, sent } = crossStarts(late);
    await Promise.all(choices.map((choice) => choice.click()));
    await Promise.all([first, other].map((page) => inPhase(page, 'compare').waitFor(PATIENCE)));
    assert.equal(held.length, 2, 'both devices sent a start');
    assert.equal(await emojis(first), await emojis(other), 'both show the same emoji');
    for (const page of [first, other]) {
      assert.equal(await dialogOf(page).getByTestId('verification-failure').count(), 0);
    }
    assert.equal(sent.filter((what) => what.endsWith(' accept')).length, 1, sent.join(', '));

    if (end === 'They Match') {
      await press(other, end);
      await press(first, end);
      await inPhase(first, 'done').getByText('is verified').waitFor(PATIENCE);
      await inPhase(other, 'done').getByText('This device is verified').waitFor(PATIENCE);
      await press(first, 'Done');
    } else {
      const [ends, hears] = who === 'new' ? [other, first] : [first, other];
      await press(ends, end);
      const heard = inPhase(hears, 'cancelled');
      await heard.getByText('The verification was canceled on the other device').waitFor(PATIENCE);
      const differ = 'The emoji or numbers did not match.';
      if (end === 'Cancel') {
        assert.equal(await heard.getByText(differ).count(), 0);
        // Who canceled needs no telling.
        await dialogOf(ends).waitFor({ state: 'detached', ...PATIENCE });
      } else {
        await heard.getByText(differ).waitFor(PATIENCE);
        await inPhase(ends, 'cancelled').getByText(differ).waitFor(PATIENCE);
        await press(ends, 'Close');
      }
      await press(hears, 'Close');
    }
    await dialogOf(first).waitFor({ state: 'detached', ...PATIENCE });
    round = undefined;
    pages.splice(pages.indexOf(other), 1);
    await other.context().close();
    console.log(`${deviceId}: ${late ? `the start of ${late} late, ` : ''}${end}`);
  }
  assert.deepEqual(errors, []);
  return rounds.length;
};

/**
 * The same with Element Web as the first device: it shows a code Dirac could
 * scan and offers to compare emoji, and both users pick those.
 */
const runWithElement = async () => {
  const first = await newElement(FIRST);
  const pressThere = (name) => first.getByRole('button', { name }).first().click(PATIENCE);
  const textThere = () => first.evaluate(() => document.body.innerText);
  // [Dirac's device ID, how it ends, who ends it]
  const rounds = [
    [`${SMALLER}5`, 'match'],
    [`${LARGER}5`, 'match'],
    [`${SMALLER}6`, 'cancel', 'Dirac'],
    [`${LARGER}6`, 'cancel', 'Dirac'],
    [`${SMALLER}7`, 'differ', 'Element'],
    [`${LARGER}7`, 'differ', 'Element'],
  ];
  for (const [deviceId, end, who] of rounds) {
    const other = await newDevice(deviceId, { camera: true, account: accounts[1] });
    await signInPrompt(other).getByRole('button', { name: 'Use Another Device' }).click(PATIENCE);
    await inPhase(other, 'requested').waitFor(PATIENCE);
    const accept = first.getByRole('button', { name: 'Start Verification' }).first();
    await eventually(async () => {
      const arrived = await accept.waitFor({ timeout: 8_000 }).then(
        () => true,
        () => false
      );
      if (!arrived) await press(other, 'Ask Again');
      return arrived;
    }, PATIENCE);
    const { held, sent } = crossStarts();
    await accept.click();
    const choice = inPhase(other, 'ready').getByTestId('verification-emoji');
    await choice.waitFor(PATIENCE);
    await Promise.all([choice.click(), pressThere(/^Start$/)]);
    await inPhase(other, 'compare').waitFor(PATIENCE);
    assert.equal(held.length, 2, 'both devices sent a start');
    // Seven emoji, each with its name below it.
    const names = (await emojis(other))
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^[A-Za-z ]+$/.test(line));
    assert.equal(names.length, 7, names.join(', '));
    await first.getByRole('button', { name: /they match/i }).waitFor(PATIENCE);
    const there = (await textThere()).toLowerCase();
    let from = 0;
    names.forEach((name) => {
      from = there.indexOf(name.toLowerCase(), from) + 1;
      assert.ok(from > 0, `Element shows ${name} in its place`);
    });

    if (end === 'match') {
      await press(other, 'They Match');
      await pressThere(/they match/i);
      await inPhase(other, 'done').getByText('This device is verified').waitFor(PATIENCE);
      await press(other, 'Done');
    } else if (who === 'Dirac') {
      await press(other, 'Cancel');
      await dialogOf(other).waitFor({ state: 'detached', ...PATIENCE });
    } else {
      await pressThere(/they don.t match/i);
      const heard = inPhase(other, 'cancelled');
      await heard.getByText('The verification was canceled on the other device').waitFor(PATIENCE);
      await heard.getByText('The emoji or numbers did not match.').waitFor(PATIENCE);
      await press(other, 'Close');
    }
    // Element says how it ended, and closes on a button of its own.
    await first
      .getByRole('button', { name: /they match/i })
      .waitFor({ state: 'detached', ...PATIENCE });
    console.log(`Element and ${deviceId}: ${end} (${sent.join(', ')})`);
    round = undefined;
    const close = first.getByRole('button', { name: /^(got it|ok|done|close)$/i });
    while (await close.count()) {
      // A dialog lies over the panel, and comes after it.
      await close.last().click();
      await new Promise((resolve) => {
        setTimeout(resolve, 500);
      });
    }
    pages.splice(pages.indexOf(other), 1);
    await other.context().close();
  }
  assert.deepEqual(errors, []);
  return rounds.length;
};

try {
  let rounds;
  let withElement = 0;
  try {
    rounds = process.env.CROSSED_ONLY === 'element' ? 0 : await run();
    if (element) withElement = await runWithElement();
  } catch (error) {
    // What the pages showed when a step failed says more than the failure.
    for (const page of pages) {
      const text = await page.evaluate(() => document.body.innerText).catch(() => '');
      console.error(`PAGE: ${text.slice(0, 1200)}`);
    }
    console.error(`SENT: ${sentSoFar()}`);
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, rounds, withElement }));
} finally {
  proxy.close();
  await browser.close();
}
