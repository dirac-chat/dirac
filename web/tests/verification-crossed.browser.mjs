// Two devices of one account start comparing emoji at the same moment, in the
// real app against a real homeserver: neither device's start reaches the
// other before both were sent. Whichever start counts (the specification has
// the one of the smaller device ID count), both devices show the same emoji
// and the verification goes through; and where one side cancels or says that
// the emoji differ, the other hears it.
// Then the two requests cross the same way, between two devices of one account
// and between two people in a direct chat: one of them goes on, one side waits
// and the other is asked, and nothing goes on before it accepts.
// With `ELEMENT_TEST_URL`, the address of an Element Web, the same with
// Element as the other device, and between two people in a direct chat, one of
// whom uses Element: there each step is a message in the room.
// It needs what the `app` suite needs, and Chromium, whose camera can be
// played; see the README.

/* eslint-disable no-await-in-loop, no-restricted-syntax */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { cameraFilm } from './support/cameraFilm.mjs';
import { matrixProxy } from './support/matrixProxy.mjs';
import { device, eventually, signInPrompt } from './support/homeserver.mjs';
import { closeSettings, deviceRow, openSettings } from './support/openSettings.mjs';
import {
  askFirst,
  dialogOf,
  emojis,
  inPhase,
  PATIENCE,
  press,
  verifyingDevices,
} from './support/verifying.mjs';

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

const browser = await chromium.launch({
  headless: true,
  args: cameraFilm().args,
  ...(browserName === 'chromium' ? {} : { channel: browserName }),
});

/**
 * The starts, or requests, of the round under way, each held until both
 * devices sent theirs. `late` keeps the one of that device back for longer.
 */
let round;
const cross = (crossing, late) => {
  round = { crossing, late, held: [], sent: [] };
  return round;
};
const crossStarts = (late) => cross('start', late);
const sentSoFar = () => round?.sent.join(', ');
/** Which device an access token is of. */
const deviceOf = new Map();
const proxy = await matrixProxy(homeserver, async (method, url, headers) => {
  const [, what] =
    (method === 'PUT' && url.pathname.match(/\/(?:sendToDevice|send)\/(m\.[^/]+)/)) || [];
  const from = deviceOf.get(headers.authorization) ?? 'unknown';
  let kind = what?.split('m.key.verification.')[1];
  // What an encrypted room's messages are cannot be told; the first of each
  // side, once the users picked, is its start, or its request once they asked.
  if (what === 'm.room.encrypted' && round && url.pathname.includes('/rooms/')) {
    kind = round.sent.includes(`${from} ${round.crossing}`) ? 'a later step' : round.crossing;
  }
  if (!kind) return undefined;
  round?.sent.push(`${from} ${kind}`);
  if (!round || kind !== round.crossing) return undefined;
  const { late, held } = round;
  await new Promise((resolve) => {
    held.push({ from, resolve });
    if (held.length < 2) return;
    held.forEach((one) => setTimeout(one.resolve, one.from === late ? 2_000 : 0));
  });
  return undefined;
});

const errors = [];
const pages = [];

const { signInAs, newDevice } = verifyingDevices({
  browser,
  base,
  homeserver: proxy.url,
  account: accounts[0],
  signedIn: (session) => deviceOf.set(`Bearer ${session.access_token}`, session.device_id),
  opened: (page) => {
    page.on('pageerror', (error) => errors.push(error.message));
    pages.push(page);
  },
});

/** Element Web as the device of the account with the device ID given. */
const newElement = async (deviceId, account = accounts[1]) => {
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
  await page.locator('input[name="username"]').fill(account.user, PATIENCE);
  await page.locator('input[name="password"]').fill(account.password);
  await page.locator('input[type="submit"], button[type="submit"]').first().click();
  await page.getByText('Welcome dirac-test', { exact: false }).waitFor(PATIENCE);
  return page;
};

const FIRST = 'MMMMMMMMMM';
const SMALLER = 'AAAAAAAA';
const LARGER = 'ZZZZZZZZ';

const needsSetup = (page) =>
  page.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);

const run = async (first) => {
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
 * Two requests crossed: `waits` sent the one that goes on, `asked` the other.
 * `asked` is asked instead, and once it accepts, the two verify.
 */
const oneRequestGoesOn = async (waits, asked) => {
  const { held, sent } = round;
  const accept = inPhase(asked, 'requested').getByRole('button', { name: 'Accept', exact: true });
  await accept.waitFor(PATIENCE);
  assert.equal(held.length, 2, 'both sides sent a request');
  // What still arrives of the other request changes nothing, and nobody
  // accepts but the user.
  await new Promise((resolve) => {
    setTimeout(resolve, 4_000);
  });
  await accept.waitFor(PATIENCE);
  await inPhase(waits, 'requested').waitFor(PATIENCE);
  assert.equal(
    await dialogOf(waits).getByRole('button', { name: 'Accept', exact: true }).count(),
    0,
    'one side alone is asked'
  );
  assert.equal(sent.filter((what) => what.endsWith(' ready')).length, 0, sent.join(', '));
  round = undefined;
  await accept.click();
  const sides = [waits, asked];
  for (const page of sides) {
    await inPhase(page, 'ready').getByTestId('verification-emoji').waitFor(PATIENCE);
  }
  await inPhase(waits, 'ready').getByTestId('verification-emoji').click();
  await Promise.all(sides.map((page) => inPhase(page, 'compare').waitFor(PATIENCE)));
  assert.equal(await emojis(waits), await emojis(asked), 'both show the same emoji');
  for (const page of sides) await press(page, 'They Match');
  for (const page of sides) {
    await inPhase(page, 'done').getByText('is verified').waitFor(PATIENCE);
    await press(page, 'Done');
    await dialogOf(page).waitFor({ state: 'detached', ...PATIENCE });
  }
};

/** A new device asks the account's others as the first one asks it. */
const runRequests = async (first) => {
  // [the new device's ID, whose request is late]
  const rounds = [
    [`${SMALLER}8`, undefined],
    [`${LARGER}8`, undefined],
    [`${SMALLER}9`, FIRST],
    [`${LARGER}9`, `${LARGER}9`],
  ];
  for (const [deviceId, late] of rounds) {
    const other = await newDevice(deviceId, { camera: true });
    const ask = signInPrompt(other).getByRole('button', { name: 'Use Another Device' });
    await ask.waitFor(PATIENCE);
    await openSettings(first, 'Devices & Encryption', PATIENCE);
    const verify = deviceRow(first, deviceId).getByRole('button', { name: /^Verify / });
    await verify.waitFor(PATIENCE);
    cross('request', late);
    await Promise.all([ask.click(), verify.click()]);
    const newOneWaits = deviceId < FIRST;
    await oneRequestGoesOn(newOneWaits ? other : first, newOneWaits ? first : other);
    await closeSettings(first, PATIENCE);
    pages.splice(pages.indexOf(other), 1);
    await other.context().close();
    console.log(`${deviceId}: the requests crossed${late ? `, that of ${late} late` : ''}`);
  }
  assert.deepEqual(errors, []);
  return rounds.length;
};

/** Two people with a direct chat, and the text one of them wrote there. */
const directChat = async (me, them) => {
  const mine = await device(homeserver, me);
  const theirs = await device(homeserver, them);
  const chat = await mine.createRoom({
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [theirs.userId],
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  await theirs.join(chat);
  await mine.setAccountData('m.direct', { [theirs.userId]: [chat] });
  await theirs.setAccountData('m.direct', { [mine.userId]: [chat] });
  await theirs.send(chat, 'is this really you?');
  return { mine, theirs, chat };
};

/** Two people ask each other in their direct chat, both with Dirac. */
const runRequestsOfPeople = async () => {
  const people = accounts.slice(2, 4);
  const { mine, theirs, chat } = await directChat(...people);
  await mine.send(chat, 'and you?');
  const sides = [];
  for (const [index, user] of [mine, theirs].entries()) {
    const page = await newDevice(`PERSON${index}`, { camera: true, account: people[index] });
    await needsSetup(page);
    await page.locator(`[data-room-id="${chat}"]`).first().click(PATIENCE);
    sides.push({ page, userId: user.userId });
  }
  const pressVerify = async ({ page }, { userId }) => {
    await page
      .getByTestId('timeline')
      .locator(`button[data-user-id="${userId}"]`)
      .filter({ has: page.locator('svg, img') })
      .first()
      .click(PATIENCE);
    const card = page.getByTestId('user-profile');
    await card.getByRole('button', { name: /^More about / }).click(PATIENCE);
    const verify = page.getByRole('menuitem', { name: 'Verify…', exact: true });
    await verify.waitFor(PATIENCE);
    return verify;
  };
  const [one, two] = sides;
  const presses = [await pressVerify(one, two), await pressVerify(two, one)];
  cross('request');
  await Promise.all(presses.map((verify) => verify.click()));
  const [waits, asked] = one.userId < two.userId ? [one, two] : [two, one];
  await oneRequestGoesOn(waits.page, asked.page);
  assert.deepEqual(errors, []);
  console.log('two people: the requests crossed');
  return 1;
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

/**
 * Two people verify each other in their direct chat, one with Element. Both
 * verify from one device each, which hold their accounts' keys.
 */
const runWithPerson = async () => {
  const [me, them] = accounts.slice(2, 4);
  const { theirs, chat } = await directChat(me, them);

  const first = await newElement(FIRST, them);
  const other = await newDevice(LARGER, { camera: true, account: me });
  await needsSetup(other);
  await other.locator(`[data-room-id="${chat}"]`).first().click(PATIENCE);
  const timeline = other.getByTestId('timeline');
  await timeline.getByText('is this really you?').waitFor(PATIENCE);
  const openCard = async () => {
    await timeline
      .locator(`button[data-user-id="${theirs.userId}"]`)
      .filter({ has: other.locator('svg, img') })
      .first()
      .click(PATIENCE);
    return other.getByTestId('user-profile');
  };
  const ends = ['cancel', 'match'];
  for (const end of ends) {
    // Asking closes the card.
    const card = await openCard();
    await card.getByRole('button', { name: /^More about / }).click(PATIENCE);
    await other.getByRole('menuitem', { name: 'Verify…', exact: true }).click(PATIENCE);
    await inPhase(other, 'requested').waitFor(PATIENCE);
    // Element's notice of the request comes first on the page, and counts down
    // on its other button. The profile left open by the round before has both
    // buttons too, which do something else.
    await first.getByRole('button', { name: /^ignore \(\d+\)$/i }).waitFor(PATIENCE);
    await first
      .getByRole('button', { name: /^(verify user|start verification|accept)$/i })
      .first()
      .click(PATIENCE);
    const choice = inPhase(other, 'ready').getByTestId('verification-emoji');
    await choice.waitFor(PATIENCE);
    const there = first.getByRole('button', { name: /^(verify by emoji|start)$/i }).first();
    await there.waitFor(PATIENCE);
    const { held, sent } = crossStarts();
    await Promise.all([choice.click(), there.click()]);
    await inPhase(other, 'compare').waitFor(PATIENCE);
    assert.equal(held.length, 2, 'both people sent a start');
    const match = first.getByRole('button', { name: /they match/i }).first();
    await match.waitFor(PATIENCE);
    const names = (await emojis(other))
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^[A-Za-z ]+$/.test(line));
    assert.equal(names.length, 7, names.join(', '));
    const shown = (await first.evaluate(() => document.body.innerText)).toLowerCase();
    names.forEach((name) => assert.ok(shown.includes(name.toLowerCase()), `Element shows ${name}`));
    if (end === 'cancel') {
      await press(other, 'Cancel');
      await dialogOf(other).waitFor({ state: 'detached', ...PATIENCE });
      await match.waitFor({ state: 'detached', ...PATIENCE });
    } else {
      await press(other, 'They Match');
      await match.click();
      await inPhase(other, 'done').getByText('is verified').waitFor(PATIENCE);
      await press(other, 'Done');
      const theirCard = await openCard();
      await theirCard.getByRole('img', { name: 'Verified', exact: true }).waitFor(PATIENCE);
    }
    console.log(`Element and a person: ${end} (${sent.join(', ')})`);
    round = undefined;
    const close = first.getByRole('button', { name: /^(got it|ok|done)$/i });
    if (await close.count()) await close.last().click();
  }
  assert.deepEqual(errors, []);
  return ends.length;
};

try {
  let rounds = 0;
  let requests = 0;
  let withElement = 0;
  let withPerson = 0;
  try {
    const only = process.env.CROSSED_ONLY;
    if (!only || only === 'requests') {
      // The first device gives the account its identity.
      const first = await newDevice(FIRST);
      await needsSetup(first);
      requests = await runRequests(first);
      // Element needs the accounts that are left.
      if (!element && accounts.length >= 4) requests += await runRequestsOfPeople();
      if (!only) rounds = await run(first);
    }
    if (element && (!only || only === 'element')) withElement = await runWithElement();
    if (element && (!only || only === 'person')) withPerson = await runWithPerson();
  } catch (error) {
    // What the pages showed when a step failed says more than the failure.
    for (const page of pages) {
      const text = await page.evaluate(() => document.body.innerText).catch(() => '');
      console.error(`PAGE: ${text.slice(0, 1200)}`);
    }
    console.error(`SENT: ${sentSoFar()}`);
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, requests, rounds, withElement, withPerson }));
} finally {
  proxy.close();
  await browser.close();
}
