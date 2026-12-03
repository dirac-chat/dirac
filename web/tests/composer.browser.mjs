// Drives the composer of the real app against a real homeserver: what it
// tells the room while the user types, and what it sends. Like the `room`
// suite it needs a homeserver and accounts; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, png } from './support/homeserver.mjs';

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
  await page.getByRole('button', { name: 'Login', exact: true }).click();
};

/**
 * Holds the page's requests to the backend for the methods in `window.held`
 * (say `event.raw`), until `window.release(method)`, so that a save stays at
 * one stage for as long as a step needs. `window.heldCount(method)` says how
 * many are held.
 */
const holdScript = () => {
  const held = new Map();
  window.held = new Set();
  window.heldCount = (method) => (held.get(method) ?? []).length;
  window.release = (method) => {
    window.held.delete(method);
    (held.get(method) ?? []).splice(0).forEach((send) => send());
  };
  // What the backend says of the message `window.unloadReplyOf` answers is
  // replaced by "not loaded", as for a message far back in the history,
  // whatever the backend happens to hold.
  window.unloadReplyOf = undefined;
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
              return listener.call(this, event);
            })
        );
      },
    });
  });
  [window.MessagePort, window.Worker].forEach((kind) => {
    const original = kind.prototype.postMessage;
    // eslint-disable-next-line no-param-reassign
    kind.prototype.postMessage = function postMessage(message, ...rest) {
      if (message?.t === 'req' && window.held.has(message.method)) {
        if (!held.has(message.method)) held.set(message.method, []);
        held.get(message.method).push(() => original.call(this, message, ...rest));
        return undefined;
      }
      return original.call(this, message, ...rest);
    };
  });
};

/**
 * The phone's page, once there is one: its picture is taken on a failure too.
 * @type {import('playwright-core').Page | undefined}
 */
let phonePage;

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);

  const workshop = await me.createRoom({ name: 'Workshop', preset: 'public_chat' });
  await friend.join(workshop);
  await friend.send(workshop, 'what are you making?');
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
  const message = (text) => timeline.locator('[data-item-id]').filter({ hasText: text });
  const composer = page.locator('[data-editable-name="RoomInput"]');

  await page
    .locator(`[data-room-id="${workshop}"]`)
    .getByText('Workshop', { exact: true })
    .click(PATIENCE);
  await message('what are you making?').waitFor(PATIENCE);

  // While the user types, the others see it the whole time, not with a gap
  // every few seconds; once they stop, the others see that too.
  await composer.click();
  const watching = await watchTyping(friend, workshop);
  const typingFrom = Date.now();
  while (Date.now() - typingFrom < 12_000) {
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.type('a', { delay: 0 });
    // eslint-disable-next-line no-await-in-loop
    await page.waitForTimeout(200);
  }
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

  // Someone else's notice is shown for 5 seconds at most, also when their
  // homeserver would keep it for long (v1.9.3's rule).
  await friend.put(
    `/rooms/${encodeURIComponent(workshop)}/typing/${encodeURIComponent(friend.userId)}`,
    { typing: true, timeout: 60_000 }
  );
  const typingLine = page.getByText('is typing...');
  await typingLine.waitFor(PATIENCE);
  const shownAt = Date.now();
  await typingLine.waitFor({ state: 'detached', timeout: 15_000 });
  const hiddenAfter = Date.now() - shownAt;
  assert.ok(hiddenAfter < 7000, `someone else's typing was shown ${hiddenAfter} ms`);
  const stillTyping = await friend.get(
    `/sync?timeout=0&filter=${encodeURIComponent(
      JSON.stringify({ room: { rooms: [workshop], timeline: { limit: 0 }, state: { types: [] } } })
    )}`
  );
  const serverSays = stillTyping.rooms?.join?.[workshop]?.ephemeral?.events?.find(
    (event) => event.type === 'm.typing'
  )?.content.user_ids;
  // The control: the homeserver still says so.
  assert.ok(serverSays?.includes(friend.userId), `the homeserver ended it: ${serverSays}`);
  await friend.setTyping(workshop, false);
  done.typing = true;

  // On a wide window the composer has a button that makes a poll, as the
  // add menu does on a phone.
  await page.getByRole('button', { name: 'Poll', exact: true }).click();
  await page.getByPlaceholder('Ask a question…').fill('Which wood?');
  await page.getByPlaceholder('Option 1').fill('Oak');
  await page.getByPlaceholder('Option 2').fill('Pine');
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
  const nextSent = async (send) => {
    const before = new Set((await friend.latest(workshop, 20)).map((event) => event.event_id));
    await send();
    return eventually(async () =>
      (await friend.latest(workshop, 20)).find(
        (event) => event.sender === me.userId && !before.has(event.event_id)
      )
    );
  };
  /** A reply into the `asked` thread to `target`, as v1.9.3 sent one. */
  const assertThreadReply = (sent, target) => {
    const where = sent.content['m.relates_to'] ?? {};
    const described = `${sent.type}: ${JSON.stringify(sent.content)}`;
    assert.equal(where.rel_type, 'm.thread', `left the thread: ${described}`);
    assert.equal(where.event_id, asked, described);
    assert.equal(where['m.in_reply_to']?.event_id, target, described);
    assert.equal(where.is_falling_back, false, described);
    assert.ok(sent.content['m.mentions']?.user_ids?.includes(friend.userId), described);
  };
  await openAsked();
  // By its ID: replies to it quote its text.
  const answerRow = timeline.locator(`[data-message-id="${answer}"]`);
  await answerRow.waitFor(PATIENCE);
  await answerRow.hover();
  await answerRow.getByRole('button', { name: 'Reply', exact: true }).click();
  await page.getByRole('button', { name: 'Cancel reply' }).waitFor();
  const sticker = await nextSent(async () => {
    await page.getByRole('button', { name: 'Stickers', exact: true }).click();
    await page.getByRole('button', { name: 'a plank emoji', exact: true }).click(PATIENCE);
  });
  assert.equal(sticker.type, 'm.sticker');
  assertThreadReply(sticker, answer);
  await backToTheRoom();

  // "Reply in thread" on a message of the room picks it as the message
  // answered, in place of a reply picked before, and marks the reply as one
  // in a thread. The thread opens once the answer is sent, a sticker, text
  // and files alike, and the answer goes into the thread as a reply to its
  // first message.
  const opener = message('what are you making?');
  const replyInThread = async (send) => {
    await opener.hover();
    await opener.getByRole('button', { name: 'Reply', exact: true }).click();
    await page.getByRole('button', { name: 'Cancel reply' }).waitFor();
    await starter.hover();
    await starter.getByRole('button', { name: 'Reply in thread' }).click();
    const banner = page.getByRole('button', { name: 'Cancel reply' }).locator('..');
    await banner.getByText('which plank?').waitFor(PATIENCE);
    await banner.getByText('Thread', { exact: true }).waitFor(PATIENCE);
    assert.equal(await banner.getByText('what are you making?').count(), 0);
    assert.equal(await threadHeader.count(), 0, 'the thread opened before anything was sent');
    const sent = await nextSent(send);
    assertThreadReply(sent, asked);
    await threadHeader.waitFor(PATIENCE);
    await backToTheRoom();
    return sent;
  };
  await replyInThread(async () => {
    await page.getByRole('button', { name: 'Stickers', exact: true }).click();
    await page.getByRole('button', { name: 'a plank emoji', exact: true }).click(PATIENCE);
  });
  await replyInThread(async () => {
    await composer.click();
    await page.keyboard.type('the short one, then');
    await page.keyboard.press('Enter');
  });
  const file = await replyInThread(async () => {
    const fileChooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach' }).click();
    await (
      await fileChooser
    ).setFiles([{ name: 'offcut.png', mimeType: 'image/png', buffer: png(32, [120, 90, 50]) }]);
    await page.getByTestId('upload-board').getByText('offcut.png').waitFor(PATIENCE);
    await composer.click();
    await page.keyboard.press('Enter');
  });
  assert.equal(file.content.msgtype, 'm.image', JSON.stringify(file.content));

  // Files staged in another thread's view, with the message picked by
  // "Reply in thread" still answered, go to the picked message's thread,
  // which then opens.
  const dowels = await friend.send(workshop, 'and the dowels?');
  await friend.sendEvent(workshop, 'm.room.message', {
    msgtype: 'm.text',
    body: 'oak ones',
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: dowels,
      is_falling_back: true,
      'm.in_reply_to': { event_id: dowels },
    },
  });
  // Once the new thread shows, so that nothing moves under the pointer.
  const dowelsThread = timeline.locator(`[data-thread-root="${dowels}"]`);
  await dowelsThread.waitFor(PATIENCE);
  await starter.scrollIntoViewIfNeeded();
  await starter.hover();
  await starter.getByRole('button', { name: 'Reply in thread' }).click(PATIENCE);
  await dowelsThread.click(PATIENCE);
  await threadHeader.waitFor(PATIENCE);
  await timeline.getByText('oak ones').waitFor(PATIENCE);
  const banner = page.getByRole('button', { name: 'Cancel reply' }).locator('..');
  await banner.getByText('which plank?').waitFor(PATIENCE);
  const routed = await nextSent(async () => {
    const fileChooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach' }).click();
    await (
      await fileChooser
    ).setFiles([{ name: 'shaving.png', mimeType: 'image/png', buffer: png(24, [200, 170, 120]) }]);
    await page.getByTestId('upload-board').getByText('shaving.png').waitFor(PATIENCE);
    await composer.click();
    await page.keyboard.press('Enter');
  });
  assertThreadReply(routed, asked);
  await timeline.locator(`[data-message-id="${answer}"]`).waitFor(PATIENCE);
  await threadHeader.waitFor(PATIENCE);
  await backToTheRoom();
  done.stickerReplyInThread = true;

  // A poll made in a thread goes to the room's main timeline, as in v1.9.3.
  await openAsked();
  // In a thread the upload board's share is of the timeline below the
  // thread's header, as in v1.9.3.
  const measured = await page.evaluate(() => {
    const view = document.querySelector('[style*="--room-timeline-height"]');
    const header = document.querySelector('[data-testid="thread-header"]');
    const input = document.querySelector('[data-editable-name="RoomInput"]');
    return {
      published: parseFloat(getComputedStyle(view).getPropertyValue('--room-timeline-height')),
      header: header.getBoundingClientRect(),
      inputTop: input.getBoundingClientRect().top,
    };
  });
  assert.ok(
    measured.published + measured.header.height <= measured.inputTop - measured.header.top + 1,
    `the measured timeline includes the thread's header: ${JSON.stringify(measured)}`
  );
  await page.getByRole('button', { name: 'Poll', exact: true }).click();
  await page.getByPlaceholder('Ask a question…').fill('Which glue?');
  await page.getByPlaceholder('Option 1').fill('Hide');
  await page.getByPlaceholder('Option 2').fill('Epoxy');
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
  // The composer redraws when the levels change, so the button being gone
  // for a moment proves nothing: it has to stay gone.
  await pollButton.waitFor({ state: 'detached', ...PATIENCE });
  await page.waitForTimeout(2000);
  assert.equal(await pollButton.count(), 0, 'the Poll button came back');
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
  const galleryBefore = (await friend.latest(gallery, 20)).length;
  await composer.click();
  await page.keyboard.press('Enter');
  await page
    .getByText('You are not allowed to start a poll in this room.')
    .first()
    .waitFor(PATIENCE);
  await page.waitForTimeout(2000);
  assert.ok(await page.getByTestId('upload-board').getByText('frame.png').isVisible());
  assert.equal((await friend.latest(gallery, 20)).length, galleryBefore, 'something was sent');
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
  await page.getByPlaceholder('Ask a question…').fill('Which frame?');
  await page.getByPlaceholder('Option 1').fill('Oak');
  await page.getByPlaceholder('Option 2').fill('Walnut');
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
  await notice.hover();
  await notice.getByRole('button', { name: 'Edit message' }).click(PATIENCE);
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

  // On a phone a message is edited in the composer itself.
  const phone = await openContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
  });
  await phone.addInitScript(holdScript);
  const mobile = await phone.newPage();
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
  await mobile.getByText('The message was deleted while you were editing it.').waitFor(PATIENCE);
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
  await startSave(' and sand');
  await mobile.keyboard.press('Escape');
  await editingShown.waitFor({ state: 'detached', ...PATIENCE });
  await mobile.evaluate(() => window.release('event.raw'));
  // The far notice is the newest own message after the deletion: ArrowUp
  // edits it.
  await startSave(' and plane');
  await mobile.goBack();
  await mobileTimeline.waitFor({ state: 'detached', ...PATIENCE });
  await mobile.evaluate(() => window.release('event.raw'));
  await mobile
    .locator(`[data-room-id="${workshop}"]`)
    .getByText('Workshop', { exact: true })
    .click(PATIENCE);
  await farRow.waitFor(PATIENCE);
  // Long enough for a save that went on anyway to reach the homeserver.
  await mobile.waitForTimeout(3000);
  assert.deepEqual(await replacements(), [], 'an aborted save was sent');
  assert.ok(!(await mobileComposer.innerText()).includes('and plane'));

  // Once handed over the save cannot be taken back, so Cancel and Escape do
  // nothing until the homeserver has it; then the editor closes. The edit
  // keeps the reply's implicit mention, learned by the lookup.
  await mobileComposer.click();
  await mobile.keyboard.press('ArrowUp');
  await editingShown.waitFor(PATIENCE);
  await mobile.evaluate(() => window.held.add('timeline.edit'));
  await mobile.keyboard.press('End');
  await mobile.keyboard.type(' exactly');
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
  done.savingEditIsNotCancelled = true;
  done.nothingChangesAnEditBeingSaved = true;
  await phone.close();

  assert.deepEqual(errors, []);
};

try {
  const context = await openContext();
  const page = await context.newPage();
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
    console.error(['CONSOLE', ...lines].join(' | '));
    if (process.env.ROOM_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => undefined);
      const phone = process.env.ROOM_TEST_SCREENSHOT.replace(/\.png$/, '-phone.png');
      if (phonePage) await phonePage.screenshot({ path: phone }).catch(() => undefined);
    }
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, ...done }));
  await context.close();
} finally {
  await browser.close();
}
