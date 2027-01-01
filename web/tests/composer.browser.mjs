// Drives the composer of the real app against a real homeserver: what it
// tells the room while the user types, and what it sends. Like the `room`
// suite it needs a homeserver and accounts; see the README.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { chromium, firefox, webkit } from 'playwright-core';
import {
  device,
  eventually,
  continueForNow,
  keepLinkPreviewsOff,
  png,
} from './support/homeserver.mjs';
import { rightClick } from './support/rightClick.mjs';
import { pressSettled } from './support/pressAsItComes.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
const PATIENCE = { timeout: 60_000 };

const errors = [];
const consoleLines = [];
const done = {};
/** First right clicks on a message that brought no menu: each is a fault. */
let clicksWithoutMenu = 0;

/**
 * Who the homeserver says is typing in a room, as another member's device
 * sees it: every change, with the time it arrived. Watching starts from the
 * room's present before this resolves, so nothing typed afterwards is missed;
 * `stop()` ends it and gives the changes.
 */
const watchTyping = async (watcher, roomId) => {
  const filter = encodeURIComponent(
    JSON.stringify({
      presence: { types: [] },
      account_data: { types: [] },
      room: {
        rooms: [roomId],
        timeline: { limit: 0 },
        state: { types: [] },
        account_data: { types: [] },
        ephemeral: { types: ['m.typing'] },
      },
    })
  );
  let since = (await watcher.get(`/sync?filter=${filter}&timeout=0`)).next_batch;
  const changes = [];
  let stopped = false;
  const watching = (async () => {
    while (!stopped) {
      // eslint-disable-next-line no-await-in-loop
      const response = await watcher.get(`/sync?filter=${filter}&since=${since}&timeout=1000`);
      since = response.next_batch;
      const typing = response.rooms?.join?.[roomId]?.ephemeral?.events?.find(
        (event) => event.type === 'm.typing'
      );
      if (typing) changes.push({ at: Date.now(), userIds: typing.content.user_ids ?? [] });
    }
  })();
  return {
    changes,
    stop: async () => {
      stopped = true;
      await watching;
      return changes;
    },
  };
};

/** A browser context on the test homeserver, which is the app's only one. */
const openContext = async (options = {}) => {
  const context = await browser.newContext(options);
  // The test homeserver is the app's only and default one, so that no step
  // of the suite looks up a public homeserver.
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
  return context;
};

const login = async (page, account) => {
  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
};

/**
 * Holds the page's requests to the backend for the methods in `window.held`
 * (say `event.raw`), until `window.release(method)`, so that a save stays at
 * one stage for as long as a step needs. `window.heldCount(method)` says how
 * many are held.
 */
const holdScript = () => {
  const held = new Map();
  const awaiting = new Map();
  window.repliesSeen = {};
  window.navigations = [];
  ['pushState', 'replaceState'].forEach((method) => {
    const original = window.history[method];
    window.history[method] = function recordNavigation(...args) {
      const before = window.location.hash;
      original.apply(this, args);
      if (before !== window.location.hash || (args[2] && args[0]?.key)) {
        window.navigations.push(window.location.hash);
      }
    };
  });
  window.held = new Set();
  if (sessionStorage.getItem('hold-recovered-text')) window.held.add('timeline.send');
  window.sendTxnIds = [];
  window.sendMethods = [];
  window.typingRequests = [];
  window.heldCount = (method) => (held.get(method) ?? []).length;
  window.release = (method) => {
    window.held.delete(method);
    (held.get(method) ?? []).splice(0).forEach((send) => send());
  };
  window.refuse = (method) => {
    window.held.delete(method);
    (held.get(method) ?? []).splice(0).forEach((send) => send(true));
  };
  // What the backend says of the message `window.unloadReplyOf` answers is
  // replaced by "not loaded", as for a message far back in the history,
  // whatever the backend happens to hold.
  const unload = (value) => {
    if (!value || typeof value !== 'object' || !window.unloadReplyOf) return;
    if (Array.isArray(value)) {
      value.forEach(unload);
      return;
    }
    if (value.eventId === window.unloadReplyOf && value.inReplyTo?.event) {
      // eslint-disable-next-line no-param-reassign
      value.inReplyTo = { ...value.inReplyTo, event: { t: 'unavailable' } };
    }
    Object.values(value).forEach(unload);
  };
  [window.MessagePort, window.Worker].forEach((kind) => {
    const handler = Object.getOwnPropertyDescriptor(kind.prototype, 'onmessage');
    if (!handler?.set) return;
    Object.defineProperty(kind.prototype, 'onmessage', {
      ...handler,
      set(listener) {
        handler.set.call(
          this,
          listener &&
            ((event) => {
              unload(event.data);
              const result = listener.call(this, event);
              const method = event.data?.t === 'res' && awaiting.get(event.data.id);
              if (method) {
                awaiting.delete(event.data.id);
                window.repliesSeen[method] = (window.repliesSeen[method] ?? 0) + 1;
              }
              return result;
            })
        );
      },
    });
  });
  [window.MessagePort, window.Worker].forEach((kind) => {
    const original = kind.prototype.postMessage;
    // eslint-disable-next-line no-param-reassign
    kind.prototype.postMessage = function postMessage(message, ...rest) {
      if (message?.t === 'sub' && message.stream === 'timeline') {
        window.timelineFocus = { roomId: message.params.roomId, kind: message.params.focus?.t };
      }
      if (message?.t === 'req' && message.method === 'room.setTyping') {
        window.typingRequests.push({ at: Date.now(), typing: message.params.typing });
      }
      if (message?.t === 'req' && /^timeline\.send/.test(message.method)) {
        window.sendMethods.push(message.method);
      }
      if (message?.t === 'req' && message.method === 'timeline.send') {
        window.sendTxnIds.push(message.params.txnId);
      }
      if (message?.t === 'req' && window.held.has(message.method)) {
        if (!held.has(message.method)) held.set(message.method, []);
        held.get(message.method).push((refused = false) => {
          if (refused) {
            this.dispatchEvent(
              new MessageEvent('message', {
                data: {
                  t: 'res',
                  id: message.id,
                  ok: false,
                  error: { code: 'storage', message: 'Test queue refusal' },
                },
              })
            );
            return;
          }
          awaiting.set(message.id, message.method);
          original.call(this, message, ...rest);
        });
        return undefined;
      }
      return original.call(this, message, ...rest);
    };
  });
};

/**
 * Gives a device logged in with `device` the keys of an encrypting client: an
 * identity and a few one-time keys, signed as the spec says, so that others
 * share room keys with it.
 */
const giveKeys = async (dev) => {
  const canonical = (value) => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
      const fields = Object.keys(value)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);
      return `{${fields.join(',')}}`;
    }
    return JSON.stringify(value);
  };
  const base64 = (key) =>
    Buffer.from(key.export({ format: 'jwk' }).x, 'base64url')
      .toString('base64')
      .replace(/=+$/, '');
  const signing = crypto.generateKeyPairSync('ed25519');
  const keyId = `ed25519:${dev.deviceId}`;
  const signed = (object) => ({
    ...object,
    signatures: {
      [dev.userId]: {
        [keyId]: crypto
          .sign(null, Buffer.from(canonical(object)), signing.privateKey)
          .toString('base64')
          .replace(/=+$/, ''),
      },
    },
  });
  const deviceKeys = signed({
    user_id: dev.userId,
    device_id: dev.deviceId,
    algorithms: ['m.olm.v1.curve25519-aes-sha2', 'm.megolm.v1.aes-sha2'],
    keys: {
      [`curve25519:${dev.deviceId}`]: base64(crypto.generateKeyPairSync('x25519').publicKey),
      [keyId]: base64(signing.publicKey),
    },
  });
  const oneTimeKeys = Object.fromEntries(
    Array.from({ length: 5 }, (_, index) => [
      `signed_curve25519:AAAAA${index}`,
      signed({ key: base64(crypto.generateKeyPairSync('x25519').publicKey) }),
    ])
  );
  await dev.post('/keys/upload', { device_keys: deviceKeys, one_time_keys: oneTimeKeys });
};

/** The to-device events a device has been sent, until `check` finds one. */
const toDeviceFilter = encodeURIComponent(
  JSON.stringify({ room: { rooms: [] }, presence: { types: [] } })
);

/** The device's sync position now, to look for to-device messages from. */
const toDeviceSince = async (dev) =>
  (await dev.get(`/sync?filter=${toDeviceFilter}&timeout=0`)).next_batch;

const toDeviceUntil = async (dev, check, timeout, from) => {
  const filter = toDeviceFilter;
  let since = from;
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const query = since ? `&since=${since}` : '';
    // eslint-disable-next-line no-await-in-loop
    const response = await dev.get(`/sync?filter=${filter}&timeout=1000${query}`);
    since = response.next_batch;
    const found = (response.to_device?.events ?? []).find(check);
    if (found) return found;
  }
  return undefined;
};

/**
 * The phone's page, once there is one: its picture is taken on a failure too.
 * @type {import('playwright-core').Page | undefined}
 */
let phonePage;

/** Typed: what Playwright fills in at once stays empty in this dialog in Firefox. */
const writePoll = async (page, question, first, second) => {
  await page.getByPlaceholder('Ask a question…').pressSequentially(question);
  await page.getByPlaceholder('Option 1').pressSequentially(first);
  await page.getByPlaceholder('Option 2').pressSequentially(second);
};

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);

  const workshop = await me.createRoom({ name: 'Workshop', preset: 'public_chat' });
  await friend.join(workshop);
  const openingQuestion = await friend.send(workshop, 'what are you making?');
  // An encrypted room where the friend has a device that takes room keys.
  const vault = await me.createRoom({
    name: 'Vault',
    preset: 'public_chat',
    initial_state: [
      {
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      },
    ],
  });
  await friend.join(vault);
  const friendPhone = await device(homeserver, accounts[1]);
  await giveKeys(friendPhone);
  // A sticker of the user's own, to send later on.
  const plank = await me.upload(png(64, [150, 110, 60]));
  await me.setAccountData('im.ponies.user_emotes', {
    pack: { display_name: 'Shop', usage: ['sticker'] },
    images: {
      plank: {
        url: plank,
        body: 'a plank',
        usage: ['sticker'],
        info: { w: 64, h: 64, mimetype: 'image/png', size: 200 },
      },
    },
  });

  await login(page, accounts[0]);

  const timeline = page.getByTestId('timeline');
  // A message's buttons show while the pointer is over it. New rows can move
  // it from under the pointer before the click lands; then it is hovered
  // again.
  const messageAction = (row, name) =>
    eventually(
      async () => {
        try {
          await row.hover({ timeout: 10_000 });
          await row.getByRole('button', { name, exact: true }).click({ timeout: 5_000 });
          return true;
        } catch {
          return false;
        }
      },
      { timeout: 60_000 }
    );
  const message = (text) => timeline.locator('[data-item-id]').filter({ hasText: text });
  const composer = page.locator('[data-editable-name="RoomInput"]');

  await page
    .locator(`[data-room-id="${workshop}"]`)
    .getByText('Workshop', { exact: true })
    .click(PATIENCE);
  await message('what are you making?').waitFor(PATIENCE);

  // The suggestions for a mention: who spoke or was mentioned in a message
  // the account sent comes first, newest first; a completion taken and
  // deleted before sending counts for nothing. The silent user's name comes
  // first by the alphabet, and first in the order of names alone.
  {
    const quiet = await device(homeserver, accounts[1]);
    const talker = await device(homeserver, accounts[2]);
    const named = await device(homeserver, accounts[3]);
    const lounge = await me.createRoom({ name: 'Mention Order', preset: 'public_chat' });
    for (const { member, name } of [
      { member: quiet, name: 'Aaa Quiet' },
      { member: talker, name: 'Abe Talker' },
      { member: named, name: 'Ace Named' },
    ]) {
      await member.join(lounge);
      await member.setState(lounge, 'm.room.member', member.userId, {
        membership: 'join',
        displayname: name,
      });
    }
    await talker.send(lounge, 'anyone here?');
    await page
      .locator(`[data-room-id="${lounge}"]`)
      .getByText('Mention Order', { exact: true })
      .click(PATIENCE);
    await message('anyone here?').waitFor(PATIENCE);
    const menu = page.locator('[data-autocomplete-menu]');
    // What the empty composer shows: its placeholder.
    let empty = await composer.innerText();
    const clearComposer = () =>
      eventually(async () => {
        await composer.click();
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.press('Backspace');
        return (await composer.innerText()) === empty;
      });
    const three = [named.userId, talker.userId, quiet.userId];
    const suggested = async (typed) => {
      await clearComposer();
      await page.keyboard.type(`@${typed}`);
      await menu.getByText(quiet.userId, { exact: true }).waitFor(PATIENCE);
      const rows = await menu.locator('button').allInnerTexts();
      await page.keyboard.press('Escape');
      return three
        .map((id) => ({ id, at: rows.findIndex((row) => row.includes(id)) }))
        .filter(({ at }) => at >= 0)
        .sort((a, b) => a.at - b.at)
        .map(({ id }) => id);
    };
    const orderIs = (typed, expected) =>
      eventually(
        async () => JSON.stringify(await suggested(typed)) === JSON.stringify(expected),
        PATIENCE
      );
    const sendTyped = async (text) => {
      await page.keyboard.type(text);
      await page.keyboard.press('Enter');
      await timeline.locator('[data-message-id^="$"]').getByText(text.trim()).waitFor(PATIENCE);
    };
    // A mention sent after the talker spoke.
    await clearComposer();
    await page.keyboard.type('@ace');
    await menu.getByText(named.userId, { exact: true }).waitFor(PATIENCE);
    await page.keyboard.press('Tab');
    await sendTyped(' the glue is dry');
    await orderIs('a', [named.userId, talker.userId, quiet.userId]);
    // The silent user taken as a completion, deleted, and something else sent.
    await clearComposer();
    await page.keyboard.type('@aaa');
    await menu.getByText(quiet.userId, { exact: true }).waitFor(PATIENCE);
    await page.keyboard.press('Tab');
    await clearComposer();
    await sendTyped('never mind');
    // A later message of the talker's: once the order shows it, the sync
    // that brought the account's own message is behind it as well.
    await talker.send(lounge, 'still here');
    await message('still here').waitFor(PATIENCE);
    await orderIs('a', [talker.userId, named.userId, quiet.userId]);
    await orderIs('', [talker.userId, named.userId, quiet.userId]);
    // The thread's composer suggests in the same order.
    await clearComposer();
    await message('still here').click({ button: 'right', ...PATIENCE });
    await page.getByText('Reply in Thread', { exact: true }).click(PATIENCE);
    await composer.click();
    await page.keyboard.type('over here');
    await page.keyboard.press('Enter');
    await page.getByTestId('thread-header').waitFor(PATIENCE);
    assert.equal(await composer.count(), 1, 'one composer in the thread view');
    // The thread's composer, just sent from, shows its own placeholder.
    await eventually(async () => !(await composer.innerText()).includes('over here'));
    empty = await composer.innerText();
    await orderIs('a', [talker.userId, named.userId, quiet.userId]);
    await clearComposer();
    await page.getByRole('button', { name: 'Back to the room' }).click();
    await page.getByTestId('thread-header').waitFor({ state: 'detached', ...PATIENCE });
    done.threadMentionOrder = true;
    done.mentionOrderByRecency = true;
    done.unsentCompletionCountsForNothing = true;
  }
  await page
    .locator(`[data-room-id="${workshop}"]`)
    .getByText('Workshop', { exact: true })
    .click(PATIENCE);
  await message('what are you making?').waitFor(PATIENCE);

  // Hold a send before queue acceptance and measure the first frame with its
  // tray card. Checking after waiting for the card would miss a brief gap.
  const outboxRoom = await me.createRoom({ name: 'Outbox Layout', preset: 'public_chat' });
  const history = 'The wood has been cut.\nThe ends need sanding.\nThe varnish comes next.';
  for (let index = 1; index <= 16; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await me.send(outboxRoom, `${index}. ${history}`);
  }
  await page.locator(`[data-room-id="${outboxRoom}"]`).getByText('Outbox Layout').click(PATIENCE);
  await message('16. The wood has been cut.').waitFor(PATIENCE);
  const distanceFromBottom = (scroll) =>
    scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
  await eventually(() =>
    timeline.evaluate(
      (scroll) =>
        scroll.scrollHeight > scroll.clientHeight &&
        scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 1
    )
  );
  const heightBefore = await timeline.evaluate((scroll) => scroll.clientHeight);
  const delayedBody = 'a plank waiting to be sent';
  await composer.click();
  await page.keyboard.type(delayedBody);
  await page.evaluate(() => window.held.add('timeline.send'));
  const [firstCardFrame] = await Promise.all([
    timeline.evaluate(
      (scroll, text) =>
        new Promise((resolve) => {
          const sample = () => {
            const card = [...document.querySelectorAll('[data-outbox-entry="text"]')].find(
              (element) => element.textContent?.includes(text)
            );
            if (card) {
              window.clearTimeout(timeout);
              resolve({
                gap: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop,
                height: scroll.clientHeight,
              });
              return;
            }
            frame = requestAnimationFrame(sample);
          };
          let frame = requestAnimationFrame(sample);
          const timeout = window.setTimeout(() => {
            cancelAnimationFrame(frame);
            resolve(undefined);
          }, 15_000);
        }),
      delayedBody
    ),
    page.keyboard.press('Enter'),
  ]);
  assert.ok(firstCardFrame, 'the slow send never appeared in the outbox tray');
  assert.ok(firstCardFrame.height < heightBefore, 'the tray did not shrink the timeline');
  assert.ok(firstCardFrame.gap <= 1, `the first card frame left a ${firstCardFrame.gap}px gap`);
  await page.evaluate(() => window.release('timeline.send'));
  await timeline.locator('[data-message-id^="$"]').getByText(delayedBody).waitFor(PATIENCE);
  assert.ok((await timeline.evaluate(distanceFromBottom)) <= 1);
  await page
    .locator(`[data-room-id="${workshop}"]`)
    .getByText('Workshop', { exact: true })
    .click(PATIENCE);
  await message('what are you making?').waitFor(PATIENCE);
  done.slowSendKeepsTimelineAnchored = true;

  // While the user types, the others see it the whole time, not with a gap
  // every few seconds; once they stop, the others see that too.
  await composer.click();
  const watching = await watchTyping(friend, workshop);
  const typingFrom = Date.now();
  await page.keyboard.type('a'.repeat(60), { delay: 200 });
  const typingUntil = Date.now();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  // Only the placeholder is left.
  await eventually(async () => !(await composer.innerText()).includes('aaa'));
  // The others learn that the user stopped.
  await eventually(
    async () =>
      watching.changes.some(({ at, userIds }) => at >= typingUntil && !userIds.includes(me.userId)),
    PATIENCE
  ).catch(() => undefined);
  const changes = await watching.stop();
  const shown = changes.map(({ at, userIds }) => ({
    at: at - typingFrom,
    typing: userIds.includes(me.userId),
  }));
  const started = shown.findIndex((change) => change.typing);
  assert.ok(started >= 0, `the typing was never announced: ${JSON.stringify(shown)}`);
  const lapse = shown
    .slice(started)
    .find((change) => !change.typing && change.at < typingUntil - typingFrom);
  assert.equal(lapse, undefined, `the typing indicator went away: ${JSON.stringify(shown)}`);
  assert.ok(!shown[shown.length - 1].typing, `the typing did not end: ${JSON.stringify(shown)}`);

  const renewals = await page.evaluate(() => window.typingRequests.filter(({ typing }) => typing));
  assert.ok(renewals.length >= 3, `missing typing renewals: ${JSON.stringify(renewals)}`);

  // A pause ends the notice 5 seconds after the last renewal, also where the
  // homeserver would show it longer than it was asked to (Continuwuity and
  // Tuwunel keep one at least 15 seconds).
  const pausing = await watchTyping(friend, workshop);
  await page.keyboard.type('b', { delay: 0 });
  const pausedAt = Date.now();
  const typingSeen = (change) => change.userIds.includes(me.userId);
  await eventually(async () => pausing.changes.some(typingSeen), PATIENCE);
  await eventually(
    async () =>
      pausing.changes.slice(pausing.changes.findIndex(typingSeen)).some((c) => !typingSeen(c)),
    { timeout: 20_000 }
  ).catch(() => undefined);
  const paused = await pausing.stop();
  const ended = paused.slice(paused.findIndex(typingSeen)).find((change) => !typingSeen(change));
  assert.ok(
    ended && ended.at - pausedAt < 9000,
    `the pause did not end the typing in time: ${JSON.stringify(
      paused.map(({ at, userIds }) => ({ at: at - pausedAt, typing: userIds.includes(me.userId) }))
    )}`
  );
  await page.keyboard.press('Backspace');

  // Someone else who goes on typing is shown for as long as their
  // homeserver says so, in the open room and in another room's row, with no
  // gap: their client renews a notice of 30 seconds every 15, which Synapse
  // answers with no event at all. Once they stop, the row lets go at once
  // and the room a moment later; in a second round their message ends it.
  const bench = await me.createRoom({ name: 'Bench', preset: 'public_chat' });
  await friend.join(bench);
  const benchRow = page.locator(`[data-room-id="${bench}"]`);
  await benchRow.waitFor(PATIENCE);
  const renew = (roomId, typing) =>
    friend.put(
      `/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(friend.userId)}`,
      typing ? { typing: true, timeout: 30_000 } : { typing: false }
    );
  // What the page shows, looked at every 100 ms by the page itself.
  const sampleTyping = () =>
    page.evaluate((benchId) => {
      window.typingSamples = [];
      window.typingSampler = setInterval(() => {
        const room = !!document.querySelector('[data-testid="room-view-typing"]');
        const row = !!document.querySelector(
          `[data-room-id="${benchId}"] [data-testid="room-typing"]`
        );
        window.typingSamples.push({ at: Date.now(), room, row });
      }, 100);
    }, bench);
  const samplesSince = (from) =>
    page.evaluate((since) => {
      clearInterval(window.typingSampler);
      return window.typingSamples.filter(({ at }) => at >= since);
    }, from);
  // When the first look that found nothing came, and how many did.
  const gaps = (samples, key) => {
    const missing = samples.filter((sample) => !sample[key]);
    return missing.length === 0
      ? 'none'
      : `${missing.length} looks from ${missing[0].at - samples[0].at} ms on`;
  };
  const typingLine = page.getByTestId('room-view-typing');
  const benchTyping = benchRow.getByTestId('room-typing');
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (const ending of ['stop', 'message']) {
    await renew(workshop, true);
    await renew(bench, true);
    await typingLine.waitFor(PATIENCE);
    await benchTyping.waitFor(PATIENCE);
    const shownFrom = Date.now();
    await sampleTyping();
    for (let renewal = 1; renewal <= 2; renewal += 1) {
      await wait(15_000 - (Date.now() - shownFrom - (renewal - 1) * 15_000));
      await renew(workshop, true);
      await renew(bench, true);
    }
    await wait(38_000 - (Date.now() - shownFrom));
    const samples = await samplesSince(shownFrom);
    assert.ok(samples.length > 300, `too few samples: ${samples.length}`);
    const span = samples[samples.length - 1].at - samples[0].at;
    assert.ok(span > 35_000, `looked for only ${span} ms`);
    assert.deepEqual(
      { room: gaps(samples, 'room'), row: gaps(samples, 'row') },
      { room: 'none', row: 'none' },
      `the typing was lost (${ending})`
    );
    if (ending === 'stop') {
      const stoppedAt = Date.now();
      await renew(bench, false);
      await renew(workshop, false);
      await benchTyping.waitFor({ state: 'detached', ...PATIENCE });
      const rowAfter = Date.now() - stoppedAt;
      await typingLine.waitFor({ state: 'detached', ...PATIENCE });
      const roomAfter = Date.now() - stoppedAt;
      assert.ok(rowAfter < 4000, `the row showed a stopped typer ${rowAfter} ms`);
      assert.ok(
        roomAfter >= 4000 && roomAfter < 12_000,
        `the room let go of a stopped typer after ${roomAfter} ms, not after a moment`
      );
    } else {
      // No stop is sent: the message alone ends it, at once.
      const body = `all done ${crypto.randomUUID().slice(0, 6)}`;
      await friend.send(workshop, body);
      await message(body).waitFor(PATIENCE);
      const sentAt = Date.now();
      await typingLine.waitFor({ state: 'detached', timeout: 2000 });
      assert.ok(Date.now() - sentAt < 2000, 'the message did not end the typing at once');
      // The stop that follows does not show them again for a moment.
      await renew(workshop, false);
      await renew(bench, false);
      await wait(1500);
      assert.equal(await typingLine.count(), 0, 'the stop after the message showed them again');
      await benchTyping.waitFor({ state: 'detached', ...PATIENCE });
    }
  }
  done.typing = true;

  // Typers keep their place: a second one comes after the first whatever
  // order the homeserver names them in, also once the first stopped and
  // started again. "Dismiss typing indicator" hides them in the room and in its
  // row until they start anew, also when the room is left and opened again.
  {
    const other = await device(homeserver, accounts[2]);
    await other.join(workshop);
    const otherRenew = (typing) =>
      other.put(
        `/rooms/${encodeURIComponent(workshop)}/typing/${encodeURIComponent(other.userId)}`,
        typing ? { typing: true, timeout: 30_000 } : { typing: false }
      );
    const workshopRow = page.locator(`[data-room-id="${workshop}"]`);
    const openRoom = async (row, name) => {
      await row.getByText(name, { exact: true }).click(PATIENCE);
    };
    const names = () => typingLine.locator('b').allInnerTexts();
    await renew(workshop, true);
    await typingLine.waitFor(PATIENCE);
    const [friendName] = await names();
    await otherRenew(true);
    await eventually(async () => (await names()).length === 2, PATIENCE);
    const [, otherName] = await names();
    assert.deepEqual(await names(), [friendName, otherName], 'the newcomer did not come last');
    await renew(workshop, false);
    await wait(1500);
    await renew(workshop, true);
    await wait(3000);
    assert.deepEqual(await names(), [friendName, otherName], 'typing again moved the typer');

    await typingLine.getByRole('button', { name: 'Dismiss typing indicator' }).click();
    await typingLine.waitFor({ state: 'detached', timeout: 2000 });
    await openRoom(benchRow, 'Bench');
    await renew(workshop, true);
    await otherRenew(true);
    await wait(3000);
    assert.equal(
      await workshopRow.getByTestId('room-typing').count(),
      0,
      'the row showed a dropped typer'
    );
    await openRoom(workshopRow, 'Workshop');
    await message('all done').first().waitFor(PATIENCE);
    await wait(3000);
    assert.equal(await typingLine.count(), 0, 'reopening the room showed a dropped typer');
    // Stopped and started anew: shown again.
    await otherRenew(false);
    await wait(3000);
    await otherRenew(true);
    await typingLine.waitFor(PATIENCE);
    assert.deepEqual(await names(), [otherName], 'only the one who started anew shows');
    await otherRenew(false);
    await renew(workshop, false);
    await typingLine.waitFor({ state: 'detached', ...PATIENCE });
  }
  done.typingOrderAndDrop = true;

  // Hide Activity must cancel a renewal already scheduled by an earlier key.
  await page.clock.install();
  await page.evaluate(() => {
    window.typingRequests.length = 0;
  });
  await composer.click();
  await page.keyboard.type('ab');
  await eventually(async () =>
    page.evaluate(() => window.typingRequests.some(({ typing }) => typing))
  );
  const hideActivity = (hide) =>
    page.evaluate(async (enabled) => {
      const { setHideActivity } = await import('/tests/support/composerFixtures.ts');
      setHideActivity(enabled);
    }, hide);
  await hideActivity(true);
  await eventually(async () => page.evaluate(() => window.typingRequests.at(-1)?.typing === false));
  const typingBefore = await page.evaluate(() => window.typingRequests.length);
  await page.clock.runFor(4500);
  assert.equal(await page.evaluate(() => window.typingRequests.length), typingBefore);
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  await hideActivity(false);
  done.hideActivityCancelsRenewal = true;

  // On a wide window the composer has a button that makes a poll, as the
  // add menu does on a phone.
  await page.getByRole('button', { name: 'Poll', exact: true }).click();
  await writePoll(page, 'Which wood?', 'Oak', 'Pine');
  await page.getByRole('button', { name: 'Create poll', exact: true }).click();
  await timeline.getByTestId('poll').getByText('Which wood?').waitFor(PATIENCE);
  done.pollButton = true;

  // On a tall window the board of attached files grows with the timeline
  // instead of stopping at the height it has on a small one (450 pixels).
  await page.setViewportSize({ width: 1280, height: 1600 });
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach' }).click();
  await (
    await chooser
  ).setFiles(
    Array.from({ length: 12 }, (_, index) => ({
      name: `plank-${index + 1}.png`,
      mimeType: 'image/png',
      buffer: png(32, [100 + index * 10, 80, 40]),
    }))
  );
  const board = page.getByTestId('upload-board');
  await board.getByText('plank-12.png').waitFor(PATIENCE);
  const timelineHeight = await timeline.evaluate((scroll) => scroll.getBoundingClientRect().height);
  const boardHeight = await eventually(
    async () => {
      const height = await board.evaluate((element) => element.getBoundingClientRect().height);
      return height > 460 ? height : undefined;
    },
    { timeout: 10_000 }
  ).catch(async () => board.evaluate((element) => element.getBoundingClientRect().height));
  assert.ok(
    boardHeight > 460,
    `the board stops at ${boardHeight} pixels beside a timeline of ${timelineHeight}`
  );
  await board.getByRole('button', { name: 'Remove All' }).click();
  await board.waitFor({ state: 'detached', ...PATIENCE });
  await page.setViewportSize({ width: 1280, height: 720 });
  done.uploadBoardHeight = true;

  // A sticker sent as a reply inside a thread goes into the thread, as an
  // explicit reply that mentions the one answered.
  const asked = await friend.send(workshop, 'which plank?');
  const starter = timeline.locator(`[data-message-id="${asked}"]`);
  await starter.waitFor(PATIENCE);
  const answer = await friend.sendEvent(workshop, 'm.room.message', {
    msgtype: 'm.text',
    body: 'the long one, surely',
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: asked,
      is_falling_back: true,
      'm.in_reply_to': { event_id: asked },
    },
  });
  const threadHeader = page.getByTestId('thread-header');
  const openAsked = async () => {
    await timeline.locator(`[data-thread-root="${asked}"]`).click(PATIENCE);
    await threadHeader.waitFor(PATIENCE);
  };
  const backToTheRoom = async () => {
    await page.getByRole('button', { name: 'Back to the room' }).click();
    await threadHeader.waitFor({ state: 'detached', ...PATIENCE });
  };
  /** What the user sends next, as the homeserver has it. */
  const nextSent = async (send, roomId = workshop) => {
    const before = new Set((await friend.latest(roomId, 20)).map((event) => event.event_id));
    await send();
    return eventually(async () =>
      (await friend.latest(roomId, 20)).find(
        (event) => event.sender === me.userId && !before.has(event.event_id)
      )
    );
  };
  /** A reply into the `asked` thread to `target`, as v1.9.3 sent one. */
  const assertThreadReply = (sent, target, root = asked) => {
    const where = sent.content['m.relates_to'] ?? {};
    const described = `${sent.type}: ${JSON.stringify(sent.content)}`;
    assert.equal(where.rel_type, 'm.thread', `left the thread: ${described}`);
    assert.equal(where.event_id, root, described);
    assert.equal(where['m.in_reply_to']?.event_id, target, described);
    assert.equal(where.is_falling_back, false, described);
    assert.ok(sent.content['m.mentions']?.user_ids?.includes(friend.userId), described);
  };
  await openAsked();
  // By its ID: replies to it quote its text.
  const answerRow = timeline.locator(`[data-message-id="${answer}"]`);
  await answerRow.waitFor(PATIENCE);
  await messageAction(answerRow, 'Reply');
  await page.getByRole('button', { name: 'Cancel reply' }).waitFor();
  const sticker = await nextSent(async () => {
    await page.getByRole('button', { name: 'Stickers', exact: true }).click();
    await page.getByRole('button', { name: 'a plank emoji', exact: true }).click(PATIENCE);
  });
  assert.equal(sticker.type, 'm.sticker');
  assertThreadReply(sticker, answer);
  await backToTheRoom();

  // A thread and the main timeline each keep their own text, quote and files.
  // Sending a main-timeline draft that answers a thread opens that thread and
  // shows its earlier draft there.
  const openMain = async () => {
    await page
      .locator(`[data-room-id="${workshop}"]`)
      .getByText('Workshop', { exact: true })
      .click(PATIENCE);
    await threadHeader.waitFor({ state: 'detached', ...PATIENCE });
  };
  const draftContains = (text) =>
    eventually(async () => (await composer.innerText()).includes(text));
  const clearDraft = async () => {
    await composer.click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
  };
  const attach = async (name) => {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach' }).click();
    await (
      await chooser
    ).setFiles({
      name,
      mimeType: 'image/png',
      // Larger than the smallest limit of the compression (`composerFixtures.ts`).
      buffer: png(128, [120, 90, 50]),
    });
    await board.getByText(name).waitFor(PATIENCE);
  };
  const quote = page.getByRole('button', { name: 'Cancel reply' });
  // A room that has just opened still places its messages: a click could land
  // beside the one it is meant for.
  const standsStill = (row) =>
    eventually(async () => {
      await row.scrollIntoViewIfNeeded(PATIENCE);
      const before = await row.boundingBox();
      await page.waitForTimeout(300);
      const after = await row.boundingBox();
      return !!before && !!after && before.x === after.x && before.y === after.y;
    });
  const pickThreadReply = async (previous = openingQuestion, root = asked) => {
    const opener = timeline.locator(`[data-message-id="${previous}"]`);
    const rootRow = timeline.locator(`[data-message-id="${root}"]`);
    // In a room that had only just opened, Firefox once gave the press to the
    // message and its menu to something else. Not known is to what, and why.
    const openMenu = async (row, item) => {
      await standsStill(row);
      if (!(await rightClick(row, item, PATIENCE))) clicksWithoutMenu += 1;
      await item.click(PATIENCE);
    };
    await openMenu(opener, page.getByText('Reply', { exact: true }));
    const banner = quote.locator('..');
    await banner.getByText('what are you making?').waitFor(PATIENCE);
    const before = page.url();
    await openMenu(rootRow, page.getByText('Reply in Thread', { exact: true }));
    await banner.getByText('which plank?').waitFor(PATIENCE);
    await banner.getByText('Thread', { exact: true }).waitFor(PATIENCE);
    assert.equal(await banner.getByText('what are you making?').count(), 0);
    assert.equal(await threadHeader.count(), 0, 'the thread opened before anything was sent');
    assert.equal(page.url(), before);
  };
  const sendSticker = async () => {
    await page.getByRole('button', { name: 'Stickers', exact: true }).click();
    await page.getByRole('button', { name: 'a plank emoji', exact: true }).click(PATIENCE);
  };
  const submit = async () => {
    await composer.click();
    await page.keyboard.press('Enter');
  };
  const sendText = async (text) => {
    await composer.click();
    await page.keyboard.type(text);
    await submit();
  };
  const sendFile = async () => {
    await attach('offcut.png');
    await submit();
  };

  const sendAndOpen = async (send, roomId = workshop, root = asked) => {
    await page.evaluate(() => {
      window.navigations.length = 0;
    });
    const sent = await nextSent(send, roomId);
    assertThreadReply(sent, root, root);
    await threadHeader.waitFor(PATIENCE);
    const routes = await page.evaluate(() => [...window.navigations]);
    assert.equal(routes.length, 1, JSON.stringify(routes));
    assert.equal(new URLSearchParams(routes[0].split('?')[1]).get('thread'), root);
    return sent;
  };

  // The thread opens before the queue takes the reply: what is typed next is
  // for the thread. A local queue refusal stays in the outbox there and keeps
  // the original routing on Retry. The next draft is left intact.
  const heldInThread = async (text) => {
    await pickThreadReply();
    await page.evaluate(() => {
      window.navigations.length = 0;
      window.held.add('timeline.send');
    });
    await sendText(text);
    await eventually(
      async () => (await page.evaluate(() => window.heldCount('timeline.send'))) === 1
    );
    await threadHeader.waitFor(PATIENCE);
    const routes = await page.evaluate(() => window.navigations.splice(0));
    assert.equal(routes.length, 1, JSON.stringify(routes));
  };
  await heldInThread('retry this thread reply');
  const refusedTxn = await page.evaluate(() => window.sendTxnIds.at(-1));
  assert.ok(refusedTxn, 'the direct submission has no transaction ID');
  await page.evaluate(() => window.refuse('timeline.send'));
  const failed = page
    .locator('[data-outbox-entry="text"]')
    .filter({ hasText: 'retry this thread reply' });
  await failed.getByText('Failed — Test queue refusal').waitFor(PATIENCE);
  await composer.click();
  await page.keyboard.type('next draft');
  const retried = await nextSent(() => failed.getByRole('button', { name: 'Retry' }).click());
  assertThreadReply(retried, asked);
  assert.equal(retried.content.body, 'retry this thread reply');
  assert.equal(await page.evaluate(() => window.sendTxnIds.at(-1)), refusedTxn);
  assert.deepEqual(await page.evaluate(() => window.navigations), []);
  await draftContains('next draft');
  await clearDraft();
  await backToTheRoom();
  await openMain();
  done.directQueueRefusal = true;

  // A late acceptance leaves the user, who went back to the room, there.
  await heldInThread('accepted after leaving');
  await backToTheRoom();
  await openMain();
  await page.evaluate(() => {
    window.navigations.length = 0;
  });
  const acceptedLater = await nextSent(() => page.evaluate(() => window.release('timeline.send')));
  assertThreadReply(acceptedLater, asked);
  await page.locator('[data-outbox-entry="text"]').waitFor({ state: 'detached', ...PATIENCE });
  assert.deepEqual(await page.evaluate(() => window.navigations), []);
  assert.equal(await threadHeader.count(), 0);
  done.directAcceptanceRespectsView = true;

  const threadRow = page.locator(`[data-thread-id="${asked}"]`);
  await threadRow.click(PATIENCE);
  await messageAction(answerRow, 'Reply');
  await composer.click();
  await page.keyboard.type('thread draft');
  await attach('thread-only.png');
  await backToTheRoom();
  await openMain();
  await pickThreadReply();
  await composer.click();
  await page.keyboard.type('main draft');
  await attach('room-only.png');
  await threadRow.click(PATIENCE);
  await draftContains('thread draft');
  await quote.locator('..').getByText('the long one, surely').waitFor(PATIENCE);
  await board.getByText('thread-only.png').waitFor(PATIENCE);
  assert.ok(!(await composer.innerText()).includes('main draft'));
  assert.equal(await board.getByText('room-only.png').count(), 0);
  await backToTheRoom();
  await openMain();
  await draftContains('main draft');
  await quote.locator('..').getByText('which plank?').waitFor(PATIENCE);
  await board.getByText('room-only.png').waitFor(PATIENCE);
  assert.equal(await board.getByText('thread-only.png').count(), 0);
  const captioned = await sendAndOpen(submit);
  assert.equal(captioned.content.body, 'main draft');
  assert.equal(captioned.content.filename, 'room-only.png');
  await draftContains('thread draft');
  await board.getByText('thread-only.png').waitFor(PATIENCE);
  await quote.locator('..').getByText('the long one, surely').waitFor(PATIENCE);
  await board.getByRole('button', { name: 'Remove', exact: true }).click();
  await quote.click();
  await clearDraft();
  await backToTheRoom();
  await openMain();
  done.draftsByView = true;

  // Cancel the hand-off after the thread opens. The text and reply go
  // back into the box there, where the user sees them.
  await pickThreadReply();
  await composer.click();
  await page.keyboard.type('cancelled caption');
  await attach('cancelled.png');
  await page.evaluate(() => window.held.add('timeline.sendAttachment'));
  await submit();
  await threadHeader.waitFor(PATIENCE);
  await eventually(
    async () => (await page.evaluate(() => window.heldCount('timeline.sendAttachment'))) > 0
  );
  const outboxCard = page
    .locator('[data-outbox-entry="media"]')
    .filter({ hasText: 'cancelled caption' });
  await outboxCard.getByRole('button', { name: 'Cancel message' }).click();
  await outboxCard.waitFor({ state: 'detached', ...PATIENCE });
  await draftContains('cancelled caption');
  await quote.locator('..').getByText('which plank?').waitFor(PATIENCE);
  await board.getByText('cancelled.png').waitFor(PATIENCE);
  await board.getByRole('button', { name: 'Remove', exact: true }).click();
  await quote.click();
  await clearDraft();
  await backToTheRoom();
  await openMain();
  assert.ok(!(await composer.innerText()).includes('cancelled caption'));
  assert.equal(await quote.count(), 0);
  // Reload after withdrawing the entry. The held hand-off never reached the backend.
  await page.reload();
  await starter.waitFor(PATIENCE);
  done.outboxRestoresInSight = true;

  // Back in the room, one that is canceled goes back into the room's box. A
  // reply-only or files-only draft there is occupied too.
  const submitHeldAttachment = async (label) => {
    await pickThreadReply();
    await composer.click();
    await page.keyboard.type(label);
    await attach('held.png');
    await page.evaluate(() => window.held.add('timeline.sendAttachment'));
    await submit();
    await threadHeader.waitFor(PATIENCE);
    await eventually(
      async () => (await page.evaluate(() => window.heldCount('timeline.sendAttachment'))) > 0
    );
    return page.locator('[data-outbox-entry="media"]').filter({ hasText: label });
  };
  const cancelHeldAttachment = async (card) => {
    await card.getByRole('button', { name: 'Cancel message' }).click();
    // It waits beside the newer draft instead of going back into it.
    await card.getByRole('button', { name: 'Put back' }).waitFor(PATIENCE);
    await pressSettled(card.getByRole('button', { name: 'Delete' }));
    await card.waitFor({ state: 'detached', ...PATIENCE });
    await page.evaluate(() => window.refuse('timeline.sendAttachment'));
  };
  const heldForReply = await submitHeldAttachment('old caption for a different thread');
  await openMain();
  const nextRoot = timeline.locator(`[data-message-id="${openingQuestion}"]`);
  await messageAction(nextRoot, 'Reply in thread');
  await cancelHeldAttachment(heldForReply);
  await quote.locator('..').getByText('what are you making?').waitFor(PATIENCE);
  assert.ok(!(await composer.innerText()).includes('old caption'));
  await quote.click();

  const heldForFiles = await submitHeldAttachment('old caption for another file');
  await openMain();
  await attach('new-selection.png');
  await cancelHeldAttachment(heldForFiles);
  await board.getByText('new-selection.png').waitFor(PATIENCE);
  assert.ok(!(await composer.innerText()).includes('old caption'));
  assert.equal(await quote.count(), 0);
  await board.getByRole('button', { name: 'Remove', exact: true }).click();
  done.outboxUndoKeepsNewDraft = true;

  // Complete a real compression trial while its draft is hidden. Even if
  // the original wins the size comparison, its hold must be released.
  const compression = (mode) =>
    page.evaluate(async (nextMode) => {
      const { setLosslessCompression } = await import('/tests/support/composerFixtures.ts');
      setLosslessCompression(nextMode);
    }, mode);
  await compression('auto');
  await page.evaluate(() => {
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function holdJpeg(callback, type, quality) {
      if (type !== 'image/jpeg') {
        toBlob.call(this, callback, type, quality);
        return;
      }
      window.releaseImageTrial = () => {
        HTMLCanvasElement.prototype.toBlob = toBlob;
        window.releaseImageTrial = undefined;
        toBlob.call(this, callback, type, quality);
      };
    };
  });
  await attach('compression-switch.png');
  await eventually(async () => page.evaluate(() => !!window.releaseImageTrial));
  await openAsked();
  await page.evaluate(() => window.releaseImageTrial?.());
  await eventually(() =>
    page.evaluate(
      async ({ account, room }) => {
        const { stagedCompressionReleased } = await import('/tests/support/composerFixtures.ts');
        return stagedCompressionReleased(account, room, 'compression-switch.png');
      },
      { account: me.userId, room: workshop }
    )
  );
  await openMain();
  const afterCompression = await nextSent(submit);
  assert.equal(afterCompression.content.body, 'compression-switch.png');

  await compression('ask');
  await attach('compression-choice.png');
  const prompt = page.getByText('Compress this image?', { exact: true });
  await prompt.waitFor(PATIENCE);
  // History navigation can leave the draft without answering the dialog.
  await page.goBack();
  await threadHeader.waitFor(PATIENCE);
  await prompt.waitFor({ state: 'detached', ...PATIENCE });
  await page.goForward();
  await prompt.waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Use the original this time' }).click(PATIENCE);
  await prompt.waitFor({ state: 'detached', ...PATIENCE });
  const afterChoice = await nextSent(submit);
  assert.equal(afterChoice.content.body, 'compression-choice.png');
  done.compressionFollowsDraft = true;

  // A pasted picture needs no mouse: Enter compresses it, the next one sends.
  await composer.click();
  const pasted = await nextSent(async () => {
    await page.evaluate(
      (bytes) => {
        const data = new DataTransfer();
        data.items.add(
          new File([new Uint8Array(bytes)], 'compression-pasted.png', { type: 'image/png' })
        );
        const paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
        // Firefox leaves out what a page gives it when it makes one.
        Object.defineProperty(paste, 'clipboardData', { value: data });
        document.activeElement.dispatchEvent(paste);
      },
      [...png(128, [120, 90, 50])]
    );
    await prompt.waitFor(PATIENCE);
    await eventually(() =>
      page.evaluate(() => /^Compress/.test(document.activeElement?.textContent ?? ''))
    );
    await page.keyboard.press('Enter');
    await prompt.waitFor({ state: 'detached', ...PATIENCE });
    await eventually(() => page.evaluate(() => document.activeElement?.isContentEditable));
    await page.keyboard.press('Enter');
  });
  assert.equal(pasted.content.body, 'compression-pasted.png');
  done.compressionByKeyboard = true;

  // A picture this device can't compress (its decoder refuses it, as a
  // phone's refuses a 100-megapixel PNG) is not sent in its place unasked,
  // not even with compression on automatic: the sheet says so and offers to
  // keep it as it is or to remove it, and nothing that would compress it.
  await compression('auto');
  await page.evaluate(() => {
    const decode = window.createImageBitmap;
    window.createImageBitmap = () =>
      Promise.reject(new DOMException('The source image could not be decoded.'));
    window.restoreDecode = () => {
      window.createImageBitmap = decode;
    };
  });
  const cantCompress = page.getByTestId('compression-failed');
  const answerCantCompress = async (name, answer) => {
    await attach(name);
    await prompt.waitFor(PATIENCE);
    await cantCompress.waitFor(PATIENCE);
    assert.match(await cantCompress.innerText(), /This device can’t compress it/);
    assert.equal(
      await page.getByRole('button', { name: /^Compress|^Automatically compress/ }).count(),
      0,
      'a compression that failed is offered'
    );
    await page.getByRole('button', { name: answer, exact: true }).click(PATIENCE);
    await prompt.waitFor({ state: 'detached', ...PATIENCE });
  };
  await answerCantCompress('uncompressible-removed.png', 'Remove it');
  await board.getByText('uncompressible-removed.png').waitFor({ state: 'detached', ...PATIENCE });
  await answerCantCompress('uncompressible-kept.png', 'Keep it as it is');
  const keptAsItIs = await nextSent(submit);
  assert.equal(keptAsItIs.content.body, 'uncompressible-kept.png');
  assert.equal(keptAsItIs.content.info?.mimetype, 'image/png');
  await page.evaluate(() => window.restoreDecode());
  await compression('off');
  done.uncompressibleIsAsked = true;

  // Reload with pending text records. Undo the new one into its main
  // composer with the slash command intact, and the old one into its thread
  // with the explicit reply ID that was only stored in text.replyTo.
  const newRecordBody = 'pending notice in a thread';
  const legacyRecordBody = 'legacy pending reply';
  await pickThreadReply();
  await composer.click();
  await page.keyboard.type('/notice');
  await page.locator('button').getByText('/notice', { exact: true }).click(PATIENCE);
  await page.keyboard.type(newRecordBody);
  await page.evaluate(() => window.held.add('timeline.send'));
  await submit();
  await eventually(
    async () => (await page.evaluate(() => window.heldCount('timeline.send'))) === 1
  );
  await threadHeader.waitFor(PATIENCE);
  await backToTheRoom();
  await openMain();
  await eventually(() =>
    page.evaluate(
      async ({ current, legacy, eventId }) => {
        const { seedLegacyReply } = await import('/tests/support/composerFixtures.ts');
        return seedLegacyReply(current, legacy, eventId);
      },
      { current: newRecordBody, legacy: legacyRecordBody, eventId: answer }
    )
  );
  await page.evaluate(() => sessionStorage.setItem('hold-recovered-text', '1'));
  await page.reload();
  await composer.waitFor(PATIENCE);
  await page.evaluate(() => sessionStorage.removeItem('hold-recovered-text'));
  const textCard = (body) => page.locator('[data-outbox-entry="text"]').filter({ hasText: body });
  await textCard(newRecordBody).getByRole('button', { name: 'Cancel message' }).click(PATIENCE);
  await draftContains('/notice');
  await draftContains(newRecordBody);
  await quote.locator('..').getByText('which plank?').waitFor(PATIENCE);
  await openAsked();
  await textCard(legacyRecordBody).getByRole('button', { name: 'Cancel message' }).click(PATIENCE);
  await draftContains(legacyRecordBody);
  await quote.locator('..').getByText('the long one, surely').waitFor(PATIENCE);
  await page.evaluate(() => window.refuse('timeline.send'));
  const legacySent = await nextSent(submit);
  assertThreadReply(legacySent, answer);
  assert.equal(legacySent.content.body, legacyRecordBody);
  await openMain();
  const recoveredNotice = await sendAndOpen(submit);
  assert.equal(recoveredNotice.content.msgtype, 'm.notice');
  assert.equal(recoveredNotice.content.body, newRecordBody);
  await openMain();
  done.journalUndoRestoresBothFormats = true;

  // From the live timeline, text, stickers and attachments each open
  // the thread once. Repeat from an event-focused timeline far back in history.
  const senders = [() => sendText('sanded and ready'), sendSticker, sendFile];
  for (const send of senders) {
    // eslint-disable-next-line no-await-in-loop
    await pickThreadReply();
    // eslint-disable-next-line no-await-in-loop
    await sendAndOpen(send);
    // eslint-disable-next-line no-await-in-loop
    await backToTheRoom();
    // eslint-disable-next-line no-await-in-loop
    await openMain();
  }
  // A fresh history for each send: after visiting an old message the live
  // timeline can have it cached, so a second visit need not open an event view.
  const archivedRoom = async (label) => {
    const roomId = await friend.createRoom({
      name: `Old Workshop ${label}`,
      preset: 'public_chat',
    });
    const opener = await friend.send(roomId, 'what are you making?');
    const root = await friend.send(roomId, 'which plank?');
    for (let index = 0; index < 70; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      await friend.send(roomId, `shop notes ${index}`);
    }
    await me.join(roomId);
    return { roomId, opener, root };
  };
  for (const [index, send] of senders.entries()) {
    // eslint-disable-next-line no-await-in-loop
    const { roomId, opener, root } = await archivedRoom(index + 1);
    // eslint-disable-next-line no-await-in-loop
    await page.locator(`[data-room-id="${roomId}"]`).waitFor(PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    await page.goto(`${base}/#/home/${encodeURIComponent(roomId)}/${encodeURIComponent(root)}/`);
    // eslint-disable-next-line no-await-in-loop
    await eventually(
      async () =>
        page.evaluate((id) => {
          const focus = window.timelineFocus;
          return focus?.roomId === id && focus.kind === 'event';
        }, roomId),
      PATIENCE
    );
    // eslint-disable-next-line no-await-in-loop
    await pickThreadReply(opener, root);
    // eslint-disable-next-line no-await-in-loop
    await sendAndOpen(send, roomId, root);
    // The new thread shows what it starts with, and what was sent into it.
    // eslint-disable-next-line no-await-in-loop
    await timeline.locator(`[data-message-id="${root}"]`).waitFor(PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    await eventually(async () => (await timeline.locator('[data-message-id]').count()) === 2);
  }
  await openMain();
  done.threadReplyOpensOnce = true;

  // A poll made in a thread goes to the room's main timeline, as in v1.9.3.
  await openAsked();
  // In a thread the upload board's share is of the timeline below the
  // thread's header, as in v1.9.3.
  const measure = () => {
    const view = document.querySelector('[style*="--room-timeline-height"]');
    const header = document.querySelector('[data-testid="thread-header"]');
    const input = document.querySelector('[data-editable-name="RoomInput"]');
    return {
      published: parseFloat(getComputedStyle(view).getPropertyValue('--room-timeline-height')),
      header: header.getBoundingClientRect(),
      inputTop: input.getBoundingClientRect().top,
    };
  };
  // It is published once the header has been laid out.
  await eventually(async () => {
    const { published, header, inputTop } = await page.evaluate(measure);
    return published + header.height <= inputTop - header.top + 1;
  });
  await page.getByRole('button', { name: 'Poll', exact: true }).click();
  await writePoll(page, 'Which glue?', 'Hide', 'Epoxy');
  await page.getByRole('button', { name: 'Create poll', exact: true }).click();
  const threadPoll = await eventually(async () =>
    (
      await friend.latest(workshop, 20)
    ).find(
      (event) =>
        event.sender === me.userId &&
        JSON.stringify(event.content ?? {}).includes('Which glue?') &&
        event.type.endsWith('poll.start')
    )
  );
  assert.equal(threadPoll.content['m.relates_to'], undefined, JSON.stringify(threadPoll.content));
  await page.getByRole('button', { name: 'Back to the room' }).click();
  await page.getByTestId('thread-header').waitFor({ state: 'detached', ...PATIENCE });
  await timeline.getByTestId('poll').getByText('Which glue?').waitFor(PATIENCE);
  done.pollFromThreadInRoom = true;

  // Reply in Thread on a remote poll must replace a previously chosen quote.
  const pollQuestion = 'Which finish?';
  const remotePoll = await friend.sendEvent(workshop, 'org.matrix.msc3381.poll.start', {
    'org.matrix.msc3381.poll.start': {
      question: { 'org.matrix.msc1767.text': pollQuestion },
      kind: 'org.matrix.msc3381.poll.disclosed',
      max_selections: 1,
      answers: [
        { id: 'one', 'org.matrix.msc1767.text': 'Wax' },
        { id: 'two', 'org.matrix.msc1767.text': 'Oil' },
      ],
    },
  });
  const earlier = timeline.locator(`[data-message-id="${openingQuestion}"]`);
  await messageAction(earlier, 'Reply');
  await quote.locator('..').getByText('what are you making?').waitFor(PATIENCE);
  const remotePollRow = timeline.locator(`[data-message-id="${remotePoll}"]`);
  await messageAction(remotePollRow, 'Reply in thread');
  await quote.locator('..').getByText(pollQuestion, { exact: false }).waitFor(PATIENCE);
  assert.equal(await threadHeader.count(), 0);
  await sendAndOpen(() => sendText('Wax for this one'), workshop, remotePoll);
  await openMain();
  done.replyInPollThread = true;

  // Where the room does not let the user start a poll, none is offered. A
  // poll is sent as MSC3381's unstable type, so that is the type the room's
  // levels are read for: a room that restricts only the stable name lets the
  // user start one. The friend owns this room (a creator may always start a
  // poll) and changes its levels while the user watches.
  const POLL_TYPE = 'org.matrix.msc3381.poll.start';
  const gallery = await friend.createRoom({ name: 'Gallery', preset: 'public_chat' });
  await me.join(gallery);
  await page
    .locator(`[data-room-id="${gallery}"]`)
    .getByText('Gallery', { exact: true })
    .click(PATIENCE);
  const pollButton = page.getByRole('button', { name: 'Poll', exact: true });
  await pollButton.waitFor(PATIENCE);
  const levelsPath = `/rooms/${encodeURIComponent(gallery)}/state/m.room.power_levels/`;
  const levels = await friend.get(levelsPath);
  const pollAt = (type, level) => ({ ...levels, events: { ...levels.events, [type]: level } });
  await friend.put(levelsPath, pollAt(POLL_TYPE, 50));
  await pollButton.waitFor({ state: 'detached', ...PATIENCE });
  // Nor is `/poll` offered as a command.
  await composer.click();
  await page.keyboard.type('/pol');
  await page.locator('button').getByText('/me', { exact: true }).waitFor({ state: 'detached' });
  assert.equal(await page.locator('button').getByText('/poll', { exact: true }).count(), 0);
  // The command list takes Ctrl+A for itself: the text goes key by key.
  const clearCommand = () =>
    eventually(async () => {
      if (!(await composer.innerText()).includes('/')) return true;
      await page.keyboard.press('Backspace');
      return false;
    });
  await clearCommand();
  // Only the stable name restricted: the button is back.
  await friend.put(levelsPath, pollAt('m.poll.start', 50));
  await pollButton.waitFor(PATIENCE);
  // `/poll` chosen while allowed, with a file staged, then refused on Enter:
  // nothing leaves, the file stays on the board.
  await composer.click();
  await page.keyboard.type('/poll');
  await page.locator('button').getByText('/poll', { exact: true }).click(PATIENCE);
  const galleryChooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach' }).click();
  await (
    await galleryChooser
  ).setFiles([{ name: 'frame.png', mimeType: 'image/png', buffer: png(32, [90, 60, 30]) }]);
  await page.getByTestId('upload-board').getByText('frame.png').waitFor(PATIENCE);
  await friend.put(levelsPath, pollAt(POLL_TYPE, 50));
  await pollButton.waitFor({ state: 'detached', ...PATIENCE });
  const beforeRefusal = await page.evaluate(() => [...window.sendMethods]);
  await composer.click();
  await page.keyboard.press('Enter');
  await page
    .getByText('You are not allowed to start a poll in this room.')
    .first()
    .waitFor(PATIENCE);
  assert.ok(await page.getByTestId('upload-board').getByText('frame.png').isVisible());
  assert.deepEqual(await page.evaluate(() => window.sendMethods), beforeRefusal);
  // One file: its button says "Remove".
  await page
    .getByTestId('upload-board')
    .getByRole('button', { name: 'Remove', exact: true })
    .click();
  await composer.click();
  await page.keyboard.press('End');
  await clearCommand();
  // A dialog that is open when the right is taken away refuses to create.
  await friend.put(levelsPath, pollAt('m.poll.start', 50));
  await pollButton.click(PATIENCE);
  await writePoll(page, 'Which frame?', 'Oak', 'Walnut');
  const create = page.getByRole('button', { name: 'Create poll', exact: true });
  assert.ok(await create.isEnabled());
  await friend.put(levelsPath, pollAt(POLL_TYPE, 50));
  await eventually(async () => create.isDisabled(), PATIENCE);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  // Given the level, the user may again.
  await friend.put(levelsPath, {
    ...pollAt(POLL_TYPE, 50),
    users: { ...levels.users, [me.userId]: 50 },
  });
  await pollButton.waitFor(PATIENCE);
  await page
    .locator(`[data-room-id="${workshop}"]`)
    .getByText('Workshop', { exact: true })
    .click(PATIENCE);
  // The room's newest message: the switch is done before typing goes on.
  await timeline.getByTestId('poll').getByText('Which glue?').waitFor(PATIENCE);
  done.pollOnlyWhereAllowed = true;

  // The homeserver authorizes the encrypted event type, independently of
  // the unstable plaintext poll type.
  const encryptedGallery = await friend.createRoom({
    name: 'Encrypted gallery',
    preset: 'public_chat',
    initial_state: [
      {
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      },
    ],
  });
  const encryptedLevelsPath = `/rooms/${encodeURIComponent(
    encryptedGallery
  )}/state/m.room.power_levels/`;
  const encryptedLevels = await friend.get(encryptedLevelsPath);
  await friend.put(encryptedLevelsPath, {
    ...encryptedLevels,
    events: { ...encryptedLevels.events, 'm.room.encrypted': 50, [POLL_TYPE]: 0 },
  });
  await me.join(encryptedGallery);
  await page.locator(`[data-room-id="${encryptedGallery}"]`).click(PATIENCE);
  await page
    .getByTestId('room-title')
    .getByText('Encrypted gallery', { exact: true })
    .waitFor(PATIENCE);
  await composer.waitFor(PATIENCE);
  // The button is there until what the room allows is known.
  await pollButton.waitFor({ state: 'detached', ...PATIENCE });
  await friend.put(encryptedLevelsPath, {
    ...encryptedLevels,
    events: { ...encryptedLevels.events, 'm.room.encrypted': 0, [POLL_TYPE]: 50 },
  });
  await pollButton.waitFor(PATIENCE);
  await pollButton.click();
  await writePoll(page, 'Which color?', 'Blue', 'Green');
  await eventually(async () => create.isEnabled());
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await openMain();
  done.encryptedPollPermission = true;

  // Wait for Workshop to finish opening and return to the newest messages
  // before composing a notice that we need to see and edit in the timeline.
  await page.getByTestId('room-title').getByText('Workshop', { exact: true }).waitFor(PATIENCE);
  await remotePollRow.waitFor(PATIENCE);
  const jumpToLatest = page.getByText('Jump to Latest', { exact: true });
  if (await jumpToLatest.isVisible()) await jumpToLatest.click(PATIENCE);

  // The user's own notices are edited like their other messages, mention
  // and formatting included.
  const friendName = friend.userId.slice(1).split(':')[0];
  await composer.click();
  await page.keyboard.type('/notice');
  await page.locator('button').getByText('/notice', { exact: true }).click(PATIENCE);
  await page.keyboard.type(`@${friendName}`);
  // The suggestion shows the user ID; the name alone also labels the friend's
  // messages, and some homeservers add to a new user's name.
  await page
    .locator('button')
    .filter({ has: page.getByText(friend.userId, { exact: true }) })
    .click(PATIENCE);
  await page.keyboard.type(' the yard opens at **eight** sharp');
  await page.keyboard.press('Enter');
  // Once sent: its local echo's row is replaced when the event comes back.
  const notice = timeline
    .locator('[data-message-id^="$"]')
    .filter({ hasText: 'the yard opens at eight sharp' });
  await notice.waitFor(PATIENCE);
  await messageAction(notice, 'Edit message');
  await timeline.locator('[contenteditable="true"]').click();
  await page.keyboard.press('ControlOrMeta+End');
  for (let index = 0; index < 'sharp'.length; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.press('Backspace');
  }
  await page.keyboard.type('today');
  await page.keyboard.press('Enter');
  await message('the yard opens at eight today').getByText('(edited)').waitFor(PATIENCE);
  const noticeEdit = await eventually(async () =>
    (
      await friend.latest(workshop, 20)
    ).find(
      (event) =>
        event.content?.['m.relates_to']?.rel_type === 'm.replace' &&
        // The plain body keeps the markdown.
        event.content['m.new_content']?.body?.includes('today')
    )
  );
  const replaced = noticeEdit.content['m.new_content'];
  assert.equal(replaced.msgtype, 'm.notice');
  assert.match(replaced.formatted_body ?? '', /<strong[^>]*>eight<\/strong> today/);
  assert.ok(
    (replaced.formatted_body ?? '').includes(`https://matrix.to/#/${friend.userId}`),
    `the mention is gone: ${replaced.formatted_body}`
  );
  const mentioned = replaced['m.mentions'] ?? noticeEdit.content['m.mentions'] ?? {};
  assert.ok(mentioned.user_ids?.includes(friend.userId), JSON.stringify(noticeEdit.content));
  done.noticeEdit = true;

  // In an encrypted room the key of the room goes to the others' devices
  // while the user writes, before the message is sent, as in v1.9.3: in a
  // room with many devices the message would otherwise wait seconds for it.
  // The phone's position is taken before the room opens and its composer
  // gets the focus: the key may go then, and an initial sync does not bring
  // it everywhere.
  const phoneSince = await toDeviceSince(friendPhone);
  await page
    .locator(`[data-room-id="${vault}"]`)
    .getByText('Vault', { exact: true })
    .click(PATIENCE);
  // Until the room is open the composer is still the last room's.
  await page.getByTestId('room-title').getByText('Vault', { exact: true }).waitFor(PATIENCE);
  await composer.click();
  const sendsBefore = await page.evaluate(() => window.sendMethods.length);
  await page.keyboard.type('the code is');
  await composer.getByText('the code is').waitFor(PATIENCE);
  const roomKey = await toDeviceUntil(
    friendPhone,
    (event) => event.type === 'm.room.encrypted' && event.sender === me.userId,
    30_000,
    phoneSince
  );
  assert.ok(roomKey, 'the room key went nowhere while the user wrote');
  assert.deepEqual(await page.evaluate(() => window.sendMethods.length), sendsBefore);
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  done.roomKeyWhileWriting = true;

  // On a phone a message is edited in the composer itself.
  const phone = await openContext({
    viewport: { width: 390, height: 844 },
    isMobile: browserName !== 'firefox',
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
  });
  await phone.addInitScript(holdScript);
  // Which message each right-click reached (see `phoneMenu`).
  await phone.addInitScript(() => {
    window.contextHits = [];
    window.addEventListener(
      'contextmenu',
      (event) => {
        const row = event.target instanceof Element && event.target.closest('[data-message-id]');
        window.contextHits.push(row ? row.getAttribute('data-message-id') : null);
      },
      true
    );
  });
  const mobile = await phone.newPage();
  await keepLinkPreviewsOff(mobile);
  phonePage = mobile;
  mobile.on('pageerror', (error) => errors.push(error.message));
  // A notice that answers a message the phone has not loaded (see
  // `unloadReplyOf`): its reply mention is implicit (no pill in the text).
  const farTarget = await friend.send(workshop, 'measure twice');
  const farNotice = await me.sendEvent(workshop, 'm.room.message', {
    msgtype: 'm.notice',
    body: 'cut once',
    'm.mentions': { user_ids: [friend.userId] },
    'm.relates_to': { 'm.in_reply_to': { event_id: farTarget } },
  });
  const doomed = await me.send(workshop, 'the oak is curing');
  await mobile.addInitScript((eventId) => {
    window.unloadReplyOf = eventId;
  }, farNotice);
  await login(mobile, accounts[0]);
  // A further device of the account: it goes on unverified from the prompt
  // its sign-in opens, before anything else is opened over it.
  await continueForNow(mobile, { timeout: 60_000 });
  await mobile
    .locator(`[data-room-id="${workshop}"]`)
    .getByText('Workshop', { exact: true })
    .click(PATIENCE);
  const mobileTimeline = mobile.getByTestId('timeline');
  await mobileTimeline
    .locator('[data-item-id]')
    .filter({ hasText: 'the oak is curing' })
    .waitFor(PATIENCE);
  const mobileComposer = mobile.locator('[data-editable-name="RoomInput"]');
  const editingShown = mobile.getByText('Editing Message', { exact: true });
  // A message's touch actions, opened as a person opens them: the row is
  // brought into view first (until the view goes back, the timeline mounts
  // only the newest rows, and a change of the window's size can leave a row
  // out), the right-click waits until the row has stopped moving, and one
  // that the moving view gave to another row is made again.
  const phoneMenu = async (row, action) => {
    await eventually(
      async () => {
        if (await row.count()) return true;
        if (browserName === 'webkit') {
          // Playwright has no wheel on a phone in WebKit.
          await mobileTimeline.evaluate((shown) => {
            const scroll = [shown, ...shown.querySelectorAll('*')].find(
              (element) =>
                element.scrollHeight > element.clientHeight &&
                /auto|scroll/.test(getComputedStyle(element).overflowY)
            );
            scroll?.scrollBy(0, -600);
          });
        } else {
          await mobileTimeline.hover();
          await mobile.mouse.wheel(0, -600);
        }
        return undefined;
      },
      { timeout: 60_000, every: 300 }
    );
    const id = await row.getAttribute('data-message-id');
    for (let attempt = 1; ; attempt += 1) {
      // A change of the window's size across the phone's width builds the
      // room again: the row found may be taken off the page while it is
      // brought into view, and the new one is brought into view instead.
      await eventually(
        async () => {
          try {
            await row.scrollIntoViewIfNeeded({ timeout: 5_000 });
            return true;
          } catch (error) {
            if (String(error).includes('not attached')) return undefined;
            throw error;
          }
        },
        { timeout: 60_000, every: 300 }
      );
      let last;
      await eventually(
        async () => {
          const box = JSON.stringify(await row.boundingBox());
          const still = box === last;
          last = box;
          return still || undefined;
        },
        { timeout: 30_000, every: 200 }
      );
      const before = await mobile.evaluate(() => window.contextHits.length);
      await row.click({ button: 'right', ...PATIENCE });
      const hits = await mobile.evaluate((count) => window.contextHits.slice(count), before);
      if (hits.includes(id)) break;
      assert.ok(attempt < 3, `right-clicks meant for ${id} reached ${JSON.stringify(hits)}`);
      console.log(`note: a right-click meant for ${id} reached ${JSON.stringify(hits)}; again`);
    }
    await mobile.getByText(action, { exact: true }).click(PATIENCE);
  };

  // A message deleted while it is being edited ends the edit, and the user
  // is told why.
  await mobileComposer.click();
  await mobile.keyboard.press('ArrowUp');
  await editingShown.waitFor(PATIENCE);
  await me.put(
    `/rooms/${encodeURIComponent(workshop)}/redact/${encodeURIComponent(
      doomed
    )}/gone-${Date.now()}`,
    {}
  );
  await mobile.getByText('The message was deleted.').waitFor(PATIENCE);
  await editingShown.waitFor({ state: 'detached', ...PATIENCE });
  done.editOfDeletedMessageEnds = true;

  // Saving the edit of that notice first asks the backend who sent the
  // message it answers (`event.raw`), for the reply's mention. Until the edit
  // is handed over, Escape and leaving the room abort the save: nothing is
  // sent, and the editor's text is not sent later in its place.
  const replacements = async () =>
    (await friend.latest(workshop, 30)).filter(
      (event) =>
        event.content?.['m.relates_to']?.rel_type === 'm.replace' &&
        event.content['m.relates_to'].event_id === farNotice
    );
  const farRow = mobileTimeline.locator(`[data-message-id="${farNotice}"]`);
  await farRow.waitFor(PATIENCE);
  const savingShown = mobile.getByText('Saving edit…', { exact: true });
  const cancelEditing = mobile.getByRole('button', { name: 'Cancel editing' });
  const startSave = async (words) => {
    await mobileComposer.click();
    await mobile.keyboard.press('ArrowUp');
    await editingShown.waitFor(PATIENCE);
    await mobile.evaluate(() => window.held.add('event.raw'));
    await mobile.keyboard.press('End');
    await mobile.keyboard.type(words);
    await mobile.keyboard.press('Enter');
    await savingShown.waitFor(PATIENCE);
    await eventually(async () => (await mobile.evaluate(() => window.heldCount('event.raw'))) > 0);
    assert.ok(
      !(await cancelEditing.isDisabled()),
      'a save not yet handed over cannot be cancelled'
    );
  };
  const releaseLookup = async () => {
    const seen = await mobile.evaluate(() => window.repliesSeen['event.raw'] ?? 0);
    await mobile.evaluate(() => window.release('event.raw'));
    await eventually(
      async () => (await mobile.evaluate(() => window.repliesSeen['event.raw'])) > seen
    );
    assert.equal(await mobile.evaluate(() => window.heldCount('timeline.edit')), 0);
  };
  // An edit whose last word starts like a suggestion but brings none:
  // Escape ends the edit, as it does for any other text.
  await mobileComposer.click();
  await mobile.keyboard.press('ArrowUp');
  await editingShown.waitFor(PATIENCE);
  await mobile.keyboard.press('End');
  await mobile.keyboard.type(' :qqzzxx');
  await mobile.waitForTimeout(500);
  assert.equal(
    await mobile.locator('[data-autocomplete-menu]').count(),
    0,
    'suggestions are shown for the word'
  );
  await mobile.keyboard.press('Escape');
  await editingShown
    .waitFor({ state: 'detached', ...PATIENCE })
    .catch(() => assert.fail('Escape kept the edit open after a word with no suggestions'));
  await mobile.evaluate(() => window.held.add('timeline.edit'));
  await startSave(' and sand');
  await mobile.keyboard.press('Escape');
  await editingShown.waitFor({ state: 'detached', ...PATIENCE });
  await releaseLookup();
  // The far notice is the newest own message after the deletion: ArrowUp
  // edits it.
  await startSave(' and plane');
  await mobile.goBack();
  await mobileTimeline.waitFor({ state: 'detached', ...PATIENCE });
  await releaseLookup();
  await mobile
    .locator(`[data-room-id="${workshop}"]`)
    .getByText('Workshop', { exact: true })
    .click(PATIENCE);
  await farRow.waitFor(PATIENCE);
  // The edit left behind is there again, as it was, and not sent.
  const cancelKeptEdit = async (words) => {
    await editingShown.waitFor(PATIENCE);
    await eventually(async () => (await mobileComposer.innerText()) === words);
    await cancelEditing.click(PATIENCE);
    await editingShown.waitFor({ state: 'detached', ...PATIENCE });
  };
  await cancelKeptEdit('cut once and plane');
  // A sidebar view change within the same room also leaves a phone edit and
  // keeps the text that was there before editing.
  await mobile.setViewportSize({ width: 1100, height: 800 });
  const mobileQuote = mobile.getByRole('button', { name: 'Cancel reply' });
  const mobileThreadRoot = mobileTimeline.locator(`[data-message-id="${asked}"]`);
  await phoneMenu(mobileThreadRoot, 'Reply in Thread');
  await mobileQuote.locator('..').getByText('which plank?').waitFor(PATIENCE);
  const shareOnPhone = (text) =>
    mobile.evaluate(
      async ({ account, room, share }) => {
        const { shareText } = await import('/tests/support/composerFixtures.ts');
        await shareText(account, room, share);
      },
      { account: me.userId, room: workshop, share: text }
    );
  const mobileDraft = 'unfinished main draft';
  await mobileComposer.click();
  await mobile.keyboard.type(mobileDraft);
  // ArrowUp only starts an edit from an empty composer. Pick the message
  // from its touch actions instead when there is a draft.
  await phoneMenu(farRow, 'Edit Message');
  await editingShown.waitFor(PATIENCE);
  const stickerWhileEditing = await nextSent(async () => {
    await mobile.getByRole('button', { name: 'Stickers', exact: true }).click();
    await mobile.getByRole('button', { name: 'a plank emoji', exact: true }).click(PATIENCE);
  });
  assert.equal(stickerWhileEditing.type, 'm.sticker');
  assert.equal(stickerWhileEditing.content['m.relates_to'], undefined);
  assert.ok(await editingShown.isVisible());
  const queuedShare = 'https://example.org/cancelled-edit';
  await shareOnPhone(queuedShare);
  assert.ok(!(await mobileComposer.innerText()).includes(queuedShare));
  await cancelEditing.click();
  await eventually(async () => (await mobileComposer.innerText()).includes(queuedShare));
  await mobileQuote.locator('..').getByText('which plank?').waitFor(PATIENCE);
  await phoneMenu(farRow, 'Edit Message');
  await editingShown.waitFor(PATIENCE);
  await mobileComposer.click();
  await mobile.evaluate(() => window.held.add('event.raw'));
  await mobile.keyboard.press('End');
  await mobile.keyboard.type(' and polish');
  await mobile.keyboard.press('Enter');
  await savingShown.waitFor(PATIENCE);
  await eventually(async () => (await mobile.evaluate(() => window.heldCount('event.raw'))) > 0);
  await mobile.locator(`[data-thread-id="${asked}"]`).click(PATIENCE);
  await mobile.getByTestId('thread-header').waitFor(PATIENCE);
  await editingShown.waitFor({ state: 'detached', ...PATIENCE });
  await releaseLookup();
  assert.ok(!(await mobileComposer.innerText()).includes(mobileDraft));
  assert.ok(!(await mobileComposer.innerText()).includes('and polish'));
  await mobile.getByRole('button', { name: 'Back to the room' }).click();
  await cancelKeptEdit('cut once and polish');
  await eventually(async () => (await mobileComposer.innerText()).includes(mobileDraft));
  await mobileQuote.locator('..').getByText('which plank?').waitFor(PATIENCE);
  const mobileThreadHeader = mobile.getByTestId('thread-header');
  const holdPhoneSend = async () => {
    await mobile.evaluate(() => {
      window.navigations.length = 0;
      window.held.add('timeline.send');
    });
    await mobileComposer.click();
    await mobile.keyboard.press('Enter');
    await eventually(
      async () => (await mobile.evaluate(() => window.heldCount('timeline.send'))) === 1
    );
    await mobileThreadHeader.waitFor(PATIENCE);
  };
  const releasePhoneSend = () =>
    nextSent(() => mobile.evaluate(() => window.release('timeline.send')));
  await holdPhoneSend();
  const sentAfterEdit = await releasePhoneSend();
  assertThreadReply(sentAfterEdit, asked);
  assert.ok(sentAfterEdit.content.body.includes(mobileDraft));
  assert.ok(sentAfterEdit.content.body.includes(queuedShare));
  assert.deepEqual(await mobile.evaluate(() => window.navigations), [new URL(mobile.url()).hash]);
  await mobile.getByRole('button', { name: 'Back to the room' }).click();
  await mobile.getByText('Jump to Latest', { exact: true }).click(PATIENCE);
  await farRow.waitFor(PATIENCE);
  done.sidebarEndsPhoneEdit = true;
  assert.deepEqual(await replacements(), [], 'an aborted save was sent');
  assert.ok(!(await mobileComposer.innerText()).includes('and plane'));

  // A delayed handoff must leave a newer edit and its route in place.
  await phoneMenu(mobileThreadRoot, 'Reply in Thread');
  await mobileQuote.locator('..').getByText('which plank?').waitFor(PATIENCE);
  await mobileComposer.click();
  await mobile.keyboard.type('reply before editing');
  await holdPhoneSend();
  await mobile.getByRole('button', { name: 'Back to the room' }).click();
  await mobileThreadHeader.waitFor({ state: 'detached', ...PATIENCE });
  await mobile.getByText('Jump to Latest', { exact: true }).click(PATIENCE);
  await farRow.waitFor(PATIENCE);
  const editRoute = mobile.url();
  await phoneMenu(farRow, 'Edit Message');
  await editingShown.waitFor(PATIENCE);
  await mobileComposer.click();
  await mobile.keyboard.press('ControlOrMeta+End');
  await mobile.keyboard.insertText(' and finish');
  await eventually(async () => (await mobileComposer.innerText()).includes('cut once and finish'));

  await mobile.evaluate(() => {
    window.navigations.length = 0;
  });
  const acceptedDuringEdit = await releasePhoneSend();
  assertThreadReply(acceptedDuringEdit, asked);
  assert.equal(acceptedDuringEdit.content.body, 'reply before editing');
  await mobile.locator('[data-outbox-entry="text"]').waitFor({ state: 'detached', ...PATIENCE });
  assert.deepEqual(await mobile.evaluate(() => window.navigations), []);
  assert.equal(mobile.url(), editRoute);
  assert.ok(await editingShown.isVisible());
  assert.equal(await mobileComposer.innerText(), 'cut once and finish');
  await cancelEditing.click();
  await editingShown.waitFor({ state: 'detached', ...PATIENCE });
  done.directAcceptanceRespectsPhoneEdit = true;

  // Once handed over the save cannot be taken back, so Cancel and Escape do
  // nothing until the homeserver has it; then the editor closes. The edit
  // keeps the reply's implicit mention, learned by the lookup.
  await mobileComposer.click();
  await mobile.keyboard.type('draft under held edit');
  await phoneMenu(farRow, 'Edit Message');
  await editingShown.waitFor(PATIENCE);
  await mobile.evaluate(() => window.held.add('timeline.edit'));
  await mobileComposer.click();
  await mobile.keyboard.press('ControlOrMeta+End');
  await mobile.keyboard.insertText(' exactly');
  await eventually(async () => (await mobileComposer.innerText()).includes('cut once exactly'));
  await mobile.keyboard.press('Enter');
  await savingShown.waitFor(PATIENCE);
  await eventually(async () => mobile.evaluate(() => window.heldCount('timeline.edit') > 0));
  assert.ok(await cancelEditing.isDisabled(), 'an edit on its way can still be cancelled');
  await mobile.keyboard.press('Escape');
  assert.ok(await savingShown.isVisible(), 'Escape cancelled an edit on its way');
  // Nothing changes the editor while the save is out, the emoji board
  // included: what is saved is what it shows, and nothing added meanwhile is
  // lost when it closes.
  await mobile.getByRole('button', { name: 'Emoji', exact: true }).click();
  const emojiItem = mobile.locator('[data-emoji-type="emoji"]').first();
  await emojiItem.click(PATIENCE);
  const emoji = await emojiItem.getAttribute('data-emoji-data');
  assert.ok(emoji);
  assert.ok(
    !(await mobileComposer.innerText()).includes(emoji),
    'an emoji went into an edit being saved'
  );
  const heldShare = 'https://example.org/held-edit';
  await shareOnPhone(heldShare);
  assert.ok(!(await mobileComposer.innerText()).includes(heldShare));
  await mobile.evaluate(() => window.release('timeline.edit'));
  await savingShown.waitFor({ state: 'detached', ...PATIENCE });
  await editingShown.waitFor({ state: 'detached', ...PATIENCE });
  const [saved] = await eventually(async () => {
    const found = await replacements();
    return found.length > 0 ? found : undefined;
  });
  const savedContent = saved.content['m.new_content'];
  assert.equal(savedContent.body, 'cut once exactly', JSON.stringify(saved.content));
  assert.ok(!(await mobileComposer.innerText()).includes(emoji));
  assert.equal(savedContent.msgtype, 'm.notice');
  assert.ok(
    savedContent['m.mentions']?.user_ids?.includes(friend.userId),
    `the reply's mention is gone: ${JSON.stringify(saved.content)}`
  );
  await eventually(async () => {
    const restored = await mobileComposer.innerText();
    return restored.includes('draft under held edit') && restored.includes(heldShare);
  });
  done.phoneSharesWaitForDraft = true;
  done.savingEditIsNotCancelled = true;
  done.nothingChangesAnEditBeingSaved = true;
  // The inline sticker panel owns a temporary history entry. After sending
  // a thread reply, two Back actions lead to main and then the preceding room.
  await mobile.setViewportSize({ width: 1100, height: 800 });
  const galleryItem = mobile
    .locator(`[data-room-id="${gallery}"]`)
    .getByText('Gallery', { exact: true });
  const workshopItem = mobile
    .locator(`[data-room-id="${workshop}"]`)
    .getByText('Workshop', { exact: true });
  // The address follows the press a moment later.
  const openOnPhone = async (item, roomId) => {
    await item.click(PATIENCE);
    await mobile.waitForURL((url) => decodeURIComponent(url.hash).includes(roomId), PATIENCE);
    return mobile.url();
  };
  const precedingRoom = await openOnPhone(galleryItem, gallery);
  const mainRoom = await openOnPhone(workshopItem, workshop);
  await phoneMenu(mobileThreadRoot, 'Reply in Thread');
  await mobileQuote.locator('..').getByText('which plank?').waitFor(PATIENCE);
  const touchSticker = await nextSent(async () => {
    await mobile.getByRole('button', { name: 'Stickers', exact: true }).click();
    await mobile.getByRole('button', { name: 'a plank emoji', exact: true }).click(PATIENCE);
  });
  assert.equal(touchSticker.type, 'm.sticker');
  assertThreadReply(touchSticker, asked);
  await mobile.getByTestId('thread-header').waitFor(PATIENCE);
  await mobile.goBack();
  await mobile.waitForURL(mainRoom, PATIENCE);
  await mobile.goBack();
  await mobile.waitForURL(precedingRoom, PATIENCE);
  done.mobileStickerHistory = true;

  await phone.close();

  assert.deepEqual(errors, []);
};

try {
  const context = await openContext();
  await context.addInitScript(holdScript);
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    await run(page);
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(-1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CLICKS WITHOUT A MENU', clicksWithoutMenu].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    if (process.env.ROOM_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => undefined);
      const phone = process.env.ROOM_TEST_SCREENSHOT.replace(/\.png$/, '-phone.png');
      if (phonePage) await phonePage.screenshot({ path: phone }).catch(() => undefined);
    }
    throw error;
  }
  await context.close();
  console.log(JSON.stringify({ browser: browserName, ...done, clicksWithoutMenu }));
  // The rest ran all the same; what the page showed is printed above.
  if (clicksWithoutMenu > 0) process.exitCode = 1;
} finally {
  await browser.close();
}
