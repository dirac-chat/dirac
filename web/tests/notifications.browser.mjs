// Drives the notifications of the real app against a real homeserver: a
// direct message is announced with a sound, a room that is on screen stays
// quiet, an ordinary room announces messages and polls that name the user, a
// click opens the room at the message in the account it was for,
// an invitation is announced, a message written before an invitation was
// accepted is not announced after it, what the account reads on another
// device is neither announced nor left on the screen, nor is what comes in
// the room they have in front of them there, two tabs announce an event
// once, the tab's icon follows the unread state, and a notification shows
// the avatar of its chat or room, also when that comes late. A notification
// says what the message says, goes when the message is deleted, and names
// only its sender while "Show Message Content" is off. It needs
// what the `app` suite needs, and four accounts.
//
// The browser's notifications and sounds are replaced by recorders, so the
// suite sees what the app asks for without a notification service.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, goOnUnverified, png, say } from './support/homeserver.mjs';
import { openSettings, settingRow } from './support/openSettings.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 4) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and four DIRAC_TEST_ACCOUNTS are not set');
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

// The test homeserver is the app's only and default one, so that no step of
// the suite looks up a public homeserver.
const onlyOurs = (context) =>
  context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
/**
 * Opens the Home of the account shown. WebKit loads the page anew for the
 * address it has already, and what was recorded would be gone.
 */
const goHome = async (page) => {
  if (page.url() !== `${base}/#/home/`) await page.goto(`${base}/#/home/`);
};
const logIn = async (page, account) => {
  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
};

/** What a page asked the browser to show and to play. */
const recorded = (page) =>
  page.evaluate(() => ({
    notifications: window.testNotifications.map(({ title, body, tag }) => ({ title, body, tag })),
    sounds: window.testSounds.slice(),
  }));

/** The color near a corner of the picture the newest notification for `tag` shows. */
const pictured = (page, tag) =>
  page.evaluate(async (wanted) => {
    const last = window.testNotifications.filter((notification) => notification.tag === wanted);
    const icon = last.at(-1)?.icon;
    if (!icon) return undefined;
    const image = new Image();
    image.src = icon;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const drawing = canvas.getContext('2d');
    drawing.drawImage(image, 0, 0);
    // Not the middle, where an initial's letter would be.
    const at = [Math.floor(canvas.width / 8), Math.floor(canvas.height / 8)];
    return Array.from(drawing.getImageData(at[0], at[1], 1, 1).data.subarray(0, 3));
  }, tag);

/** The notification for `tag` shows the avatar of that color, in the end. */
const showsAvatar = async (page, tag, color) => {
  let seen;
  await eventually(async () => {
    seen = await pictured(page, tag);
    return seen?.every((value, channel) => Math.abs(value - color[channel]) <= 8);
  }, PATIENCE).catch((error) => {
    throw new Error(`${error.message}: the notification shows ${seen}, the avatar is ${color}`);
  });
};

const run = async (context, page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const stranger = await device(homeserver, accounts[2]);
  const localpart = (userId) => userId.slice(1).split(':')[0];
  const hasTag =
    (eventId) =>
    ({ tag }) =>
      tag === `${me.userId}:${eventId}`;

  // A direct chat, and an ordinary room with three people in it.
  const friendColor = /** @type {[number, number, number]} */ ([235, 190, 18]);
  const loungeColor = /** @type {[number, number, number]} */ ([191, 55, 231]);
  await friend.setAvatar(await friend.upload(png(96, friendColor)));
  const chat = await friend.createRoom({
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [me.userId],
  });
  await me.join(chat);
  await me.setAccountData('m.direct', { [friend.userId]: [chat] });
  const lounge = await friend.createRoom({
    name: 'Lounge',
    preset: 'private_chat',
    invite: [me.userId, stranger.userId],
  });
  await me.join(lounge);
  await stranger.join(lounge);
  const loungeAvatar = await friend.upload(png(96, loungeColor));
  await friend.setState(lounge, 'm.room.avatar', '', { url: loungeAvatar });
  await friend.send(lounge, 'before anyone looked');

  await logIn(page, accounts[0]);
  await page.locator(`[data-room-id="${lounge}"]`).waitFor(PATIENCE);

  // What was there before the app came up is not announced.
  await page.waitForTimeout(2000);
  assert.deepEqual((await recorded(page)).notifications, []);

  // A direct message is announced: the chat, what was written, and a sound.
  await page.evaluate(() => {
    /** @type {any} */ (window).rejectNotificationSound = true;
  });
  const hello = await friend.send(chat, 'are you there?');
  const first = await eventually(async () => {
    const { notifications } = await recorded(page);
    return notifications.find(hasTag(hello));
  }, PATIENCE);
  assert.match(first.title, new RegExp(localpart(friend.userId)));
  assert.equal(first.body, 'are you there?');
  // With the friend's avatar, although nothing had fetched it in that size.
  await showsAvatar(page, `${me.userId}:${hello}`, friendColor);
  await eventually(async () =>
    (await recorded(page)).sounds.some((src) => /notification/.test(src))
  );

  const deliveryOf = (event) =>
    page.evaluate(
      ({ account, eventId }) => {
        const key = `notificationDeliveryRecords:${encodeURIComponent(
          `notificationDeliveries:${account}`
        )}:${encodeURIComponent(eventId)}`;
        return {
          soundDeliveredAt: localStorage.getItem(`${key}:soundDeliveredAt`) ?? undefined,
          desktopDeliveredAt: localStorage.getItem(`${key}:desktopDeliveredAt`) ?? undefined,
        };
      },
      { account: me.userId, eventId: event }
    );
  const delivery = await eventually(async () => {
    const record = await deliveryOf(hello);
    return record?.desktopDeliveredAt && record;
  }, PATIENCE);
  assert.equal(delivery.soundDeliveredAt, undefined, 'a refused sound was recorded as delivered');

  // The tab's icon says that something waits.
  const icon = () => page.evaluate(() => document.querySelector('#favicon').dataset.state ?? '');
  await eventually(async () => /unread|highlight/.test(await icon()), PATIENCE);

  // With the chat on screen, the next message is not announced.
  await page.goto(`${base}/#/direct/${encodeURIComponent(chat)}/`);
  await page.getByTestId('timeline').getByText('are you there?').waitFor(PATIENCE);
  const quiet = await friend.send(chat, 'ah, there you are');
  await page.getByTestId('timeline').getByText('ah, there you are').waitFor(PATIENCE);
  await page.waitForTimeout(1500);
  assert.equal((await recorded(page)).notifications.filter(hasTag(quiet)).length, 0);

  // An ordinary room only marks itself unread for a plain message, and
  // announces one that names the user.
  // The room's avatar takes its time: the notification does not wait for
  // it, and shows it once it is there.
  // Firefox and WebKit do not let the suite hold what a service worker
  // fetches: there it only shows, in time.
  const slow = `**/thumbnail/${loungeAvatar.slice('mxc://'.length)}?*`;
  let held = !(browserName in engines) || browserName === 'chromium';
  await context.route(slow, async (route) => {
    held = true;
    await new Promise((resolve) => {
      setTimeout(resolve, 4_000);
    });
    await route.continue();
  });
  const plain = await stranger.send(lounge, 'nothing to see');
  const naming = await stranger.sendEvent(lounge, 'm.room.message', {
    msgtype: 'm.text',
    body: 'you should see this',
    'm.mentions': { user_ids: [me.userId] },
  });
  const mention = await eventually(async () => {
    const { notifications } = await recorded(page);
    return notifications.find(hasTag(naming));
  }, PATIENCE);
  assert.equal(mention.title, 'Lounge');
  assert.match(
    mention.body,
    new RegExp(`^.*${localpart(stranger.userId)}.*: you should see this$`)
  );
  const meanwhile = await pictured(page, `${me.userId}:${naming}`);
  assert.ok(meanwhile, 'a notification without any picture');
  if (held) assert.notDeepEqual(meanwhile, loungeColor, 'the avatar was not held back');
  await showsAvatar(page, `${me.userId}:${naming}`, loungeColor);
  await context.unroute(slow);
  // And the icon now says that something names the user.
  await eventually(async () => /highlight/.test(await icon()), PATIENCE);
  assert.equal((await recorded(page)).notifications.filter(hasTag(plain)).length, 0);

  await page.evaluate(() => {
    /** @type {any} */ (window).rejectNotificationBanner = true;
  });
  const missedBanner = await stranger.sendEvent(lounge, 'm.room.message', {
    msgtype: 'm.text',
    body: 'A mention with a refused banner',
    'm.mentions': { user_ids: [me.userId] },
  });
  const played = await eventually(async () => {
    const record = await deliveryOf(missedBanner);
    return record?.soundDeliveredAt && record;
  }, PATIENCE);
  assert.equal(played.desktopDeliveredAt, undefined, 'a failed banner was recorded as delivered');

  // A poll that names the user says what it asks.
  const question = 'Which finish?';
  const poll = await stranger.sendEvent(lounge, 'org.matrix.msc3381.poll.start', {
    'org.matrix.msc1767.text': question,
    'org.matrix.msc3381.poll.start': {
      question: { 'org.matrix.msc1767.text': question },
      kind: 'org.matrix.msc3381.poll.disclosed',
      max_selections: 1,
      answers: [
        { id: 'one', 'org.matrix.msc1767.text': 'Wax' },
        { id: 'two', 'org.matrix.msc1767.text': 'Oil' },
      ],
    },
    'm.mentions': { user_ids: [me.userId] },
  });
  const pollNotification = await eventually(async () => {
    const { notifications } = await recorded(page);
    return notifications.find(hasTag(poll));
  }, PATIENCE);
  assert.equal(pollNotification.title, 'Lounge');
  assert.match(
    pollNotification.body,
    new RegExp(`^.*${localpart(stranger.userId)}.*: Poll: Which finish\\?$`)
  );

  // Every other kind of message, in the direct chat, which is off the screen.
  await goHome(page);
  const shownFor = (eventId) =>
    eventually(async () => {
      const { notifications } = await recorded(page);
      return notifications.findLast(hasTag(eventId));
    }, PATIENCE);
  const picture = await friend.upload(png(16, friendColor));
  const kinds = [
    ['m.room.message', { msgtype: 'm.image', body: 'boat.png', url: picture }, 'Sent an image'],
    ['m.room.message', { msgtype: 'm.emote', body: 'waves' }, '* waves'],
    [
      'm.room.message',
      {
        msgtype: 'm.text',
        body: `> <${me.userId}> a quote\n\nthe answer`,
        'm.relates_to': { 'm.in_reply_to': { event_id: hello } },
      },
      'the answer',
    ],
  ];
  for (const [type, content, text] of kinds) {
    const eventId = await friend.sendEvent(chat, type, content);
    const { body } = await shownFor(eventId);
    assert.equal(body, text);
  }

  // In a thread, a reply that names the user is announced as in the room, and
  // one that does not is not. A click opens the thread at the message, and
  // what is read there takes its notification along.
  const inThread = (body, names) =>
    stranger.sendEvent(lounge, 'm.room.message', {
      msgtype: 'm.text',
      body,
      ...(names ? { 'm.mentions': { user_ids: [me.userId] } } : {}),
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: naming,
        is_falling_back: true,
        'm.in_reply_to': { event_id: naming },
      },
    });
  const aside = await inThread('talking among ourselves');
  const asked = await inThread('what do you say?', true);
  assert.match((await shownFor(asked)).body, /: what do you say\?$/);
  const askedAgain = await inThread('anyone?', true);
  assert.match((await shownFor(askedAgain)).body, /: anyone\?$/);
  assert.equal((await recorded(page)).notifications.filter(hasTag(aside)).length, 0);
  await page.evaluate(
    (tag) => window.testNotifications.find((n) => n.tag === tag).onclick(),
    `${me.userId}:${asked}`
  );
  await page.waitForURL((url) => {
    const [path, query] = url.hash.split('?');
    return (
      decodeURIComponent(path).includes(asked) &&
      new URLSearchParams(query).get('thread') === naming
    );
  }, PATIENCE);
  await page.getByTestId('thread-header').waitFor(PATIENCE);
  await page.getByTestId('timeline').getByText('what do you say?').waitFor(PATIENCE);
  await eventually(
    () =>
      page.evaluate(
        (tag) => window.testNotifications.filter((n) => n.tag === tag).every((n) => n.closed),
        `${me.userId}:${askedAgain}`
      ),
    PATIENCE
  );
  await goHome(page);

  // A deleted message takes its notification along.
  const closedFor = (eventId) =>
    page.evaluate(
      (tag) => window.testNotifications.filter((n) => n.tag === tag).every((n) => n.closed),
      `${me.userId}:${eventId}`
    );
  const regret = await friend.send(chat, 'sent by mistake');
  assert.equal((await shownFor(regret)).body, 'sent by mistake');
  assert.equal(await closedFor(regret), false);
  await friend.put(
    `/rooms/${encodeURIComponent(chat)}/redact/${encodeURIComponent(regret)}/regret-${Date.now()}`,
    {}
  );
  await eventually(() => closedFor(regret), PATIENCE);

  // With "Show message content" off, the notification on the screen loses its
  // text, and the next one names only who wrote.
  const contentSwitch = settingRow(page, 'notifyContent').getByRole('switch');
  const openNotificationSettings = async () => {
    await openSettings(page, 'Notifications');
    await contentSwitch.waitFor(PATIENCE);
  };
  const onScreen = await friend.send(chat, 'the code is 4711');
  assert.equal((await shownFor(onScreen)).body, 'the code is 4711');
  await openNotificationSettings();
  assert.equal(await contentSwitch.getAttribute('aria-checked'), 'true', 'on from the start');
  await contentSwitch.click();
  const generic = new RegExp(`^New inbox notification from .*${localpart(friend.userId)}`);
  await eventually(async () => generic.test((await shownFor(onScreen)).body), PATIENCE);
  const secret = await friend.send(chat, 'nobody reads this over a shoulder');
  assert.match((await shownFor(secret)).body, generic);
  assert.equal(await contentSwitch.getAttribute('aria-checked'), 'false');
  await contentSwitch.click();
  const open = await friend.send(chat, 'and this one again');
  assert.equal((await shownFor(open)).body, 'and this one again');
  await page.keyboard.press('Escape');
  await contentSwitch.waitFor({ state: 'detached', ...PATIENCE });

  // An invitation is announced, with its own wording and sound.
  const invitation = await stranger.createRoom({ name: 'Backroom', preset: 'private_chat' });
  await stranger.invite(invitation, me.userId);
  await eventually(async () => {
    const { notifications, sounds } = await recorded(page);
    return (
      notifications.some(
        ({ title, body }) => title === 'Invitation' && body === 'You have 1 new invitation request.'
      ) && sounds.some((src) => /invite/.test(src))
    );
  }, PATIENCE);

  // A direct message written while the account was only invited is history
  // once the invitation is accepted: it is not announced, also when the app
  // is not in front and the chat opens. One written after the join is
  // announced, once.
  const doorstep = await friend.createRoom({
    name: 'Doorstep',
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [me.userId],
  });
  const knock = await friend.send(doorstep, 'anyone home?');
  await page.goto(`${base}/#/home/${encodeURIComponent(doorstep)}/`);
  await page.evaluate(() => {
    document.hasFocus = () => false;
  });
  await page
    .getByTestId('room-card')
    .getByRole('button', { name: 'Join', exact: true })
    .click(PATIENCE);
  await page.getByTestId('timeline').getByText('anyone home?').waitFor(PATIENCE);
  const announced = async (eventId) =>
    (await recorded(page)).notifications.filter(hasTag(eventId)).length;
  await page.waitForTimeout(5000);
  assert.equal(await announced(knock), 0);
  const welcome = await friend.send(doorstep, 'come in');
  await eventually(async () => (await announced(welcome)) > 0, PATIENCE);
  await page.waitForTimeout(3000);
  assert.equal(await announced(welcome), 1);
  assert.equal(await announced(knock), 0);
  // The window comes back to the front: the chat on screen is read, and
  // the account is left as the step found it.
  await page.evaluate(() => {
    delete document.hasFocus;
    document.dispatchEvent(new FocusEvent('focusin'));
  });
  await page
    .locator(`[data-room-id="${doorstep}"] [data-testid="unread-badge"]`)
    .waitFor({ state: 'detached', ...PATIENCE });
  await goHome(page);

  // The account is in the chat on another device. The notification of what
  // it has not read goes once it does; what it reads there as it comes is
  // never announced here, with no sound; and one it leaves unread there is.
  const unseen = await friend.send(chat, 'on your phone?');
  await eventually(async () => (await announced(unseen)) > 0, PATIENCE);
  const isClosed = (eventId) =>
    page.evaluate(
      (tag) => window.testNotifications.findLast((n) => n.tag === tag).closed === true,
      `${me.userId}:${eventId}`
    );
  assert.equal(await isClosed(unseen), false);
  await me.readUpTo(chat, unseen);
  await eventually(() => isClosed(unseen), PATIENCE);
  await page.waitForTimeout(2000);
  const soundsBefore = (await recorded(page)).sounds.length;
  const along = [];
  for (const delay of [0, 150, 600]) {
    const eventId = await friend.send(chat, `reading along ${delay}`);
    await page.waitForTimeout(delay);
    await me.readUpTo(chat, eventId);
    along.push(eventId);
  }
  await page.waitForTimeout(4000);
  for (const eventId of along) assert.equal(await announced(eventId), 0);
  assert.equal((await recorded(page)).sounds.length, soundsBefore);
  const left = await friend.send(chat, 'and now?');
  await eventually(async () => (await announced(left)) > 0, PATIENCE);
  await me.readUpTo(chat, left);

  // The same with Dirac itself on the other device: the user is at its
  // window, in the chat, and then no longer at that window.
  const elsewhere = await context.browser().newContext();
  await onlyOurs(elsewhere);
  const desk = await elsewhere.newPage();
  await goOnUnverified(desk);
  await logIn(desk, accounts[0]);
  await desk.locator(`[data-room-id="${lounge}"]`).waitFor(PATIENCE);
  await desk.goto(`${base}/#/direct/${encodeURIComponent(chat)}/`);
  const deskRows = desk.getByTestId('timeline');
  await deskRows.getByText('and now?').waitFor(PATIENCE);
  await desk.getByRole('textbox').last().click();
  // Its first read of the chat, after which the others know the user is there.
  await friend.send(chat, 'at your desk?');
  await deskRows.getByText('at your desk?').waitFor(PATIENCE);
  await page.waitForTimeout(4000);
  const heard = (await recorded(page)).sounds.length;
  const talk = [];
  for (let i = 0; i < 5; i += 1) {
    talk.push(await friend.send(chat, `talking ${i}`));
    await page.waitForTimeout(i % 2 ? 1200 : 200);
  }
  await page.waitForTimeout(4000);
  for (const eventId of talk) {
    assert.equal(await announced(eventId), 0, 'announced while the user chats at another device');
  }
  assert.equal((await recorded(page)).sounds.length, heard);
  // What that window does not read is in front of the user there too: an
  // answer in a thread to what they just wrote, and what comes while they
  // look at older messages. In a room and in a direct chat, of this step's
  // own: the answers stay unread in their threads.
  const study = await friend.createRoom({
    name: 'Study',
    preset: 'private_chat',
    invite: [me.userId, stranger.userId],
  });
  const den = await friend.createRoom({
    name: 'Den',
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [me.userId],
  });
  for (const room of [study, den]) {
    // Before the account joins, and so not announced.
    for (let i = 0; i < 40; i += 1) await friend.send(room, `of old ${i}`);
    await me.join(room);
    await desk.locator(`[data-room-id="${room}"]`).waitFor(PATIENCE);
  }
  // Not the sounds of the two invitations.
  await page.waitForTimeout(2000);
  const heardHere = (await recorded(page)).sounds.length;
  const inFront = [];
  for (const [room, path] of [
    [study, 'home'],
    [den, 'direct'],
  ]) {
    await desk.goto(`${base}/#/${path}/${encodeURIComponent(room)}/`);
    await deskRows.getByText('of old 39', { exact: true }).waitFor(PATIENCE);
    await say(desk, `my question in ${path}`);
    const question = await eventually(
      async () => (await me.latest(room, 10)).find((event) => event.sender === me.userId)?.event_id,
      PATIENCE
    );
    // Sooner than this nobody answers what somebody just wrote.
    await page.waitForTimeout(1000);
    const names = { 'm.mentions': { user_ids: [me.userId] } };
    const answer = (body) =>
      friend.sendEvent(room, 'm.room.message', {
        ...names,
        msgtype: 'm.text',
        body,
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: question,
          is_falling_back: false,
          'm.in_reply_to': { event_id: question },
        },
      });
    for (const body of ['an answer in a thread', 'and another']) {
      inFront.push([`${path}: ${body}`, await answer(body)]);
      await page.waitForTimeout(2500);
    }
    await deskRows.hover();
    await desk.mouse.wheel(0, -900);
    await page.waitForTimeout(800);
    for (const body of ['further down', 'further down still']) {
      const content = { ...names, msgtype: 'm.text', body };
      inFront.push([`${path}: ${body}`, await friend.sendEvent(room, 'm.room.message', content)]);
      await page.waitForTimeout(2500);
    }
  }
  await page.waitForTimeout(2000);
  const loud = [];
  for (const [what, eventId] of inFront) if (await announced(eventId)) loud.push(what);
  assert.deepEqual(loud, [], 'announced though in front of the user at another device');
  for (const room of [study, den]) {
    await me.post(`/rooms/${encodeURIComponent(room)}/leave`, {});
    await page.locator(`[data-room-id="${room}"]`).waitFor({ state: 'detached', ...PATIENCE });
  }
  await desk.goto(`${base}/#/direct/${encodeURIComponent(chat)}/`);
  await deskRows.getByText('talking 4').waitFor(PATIENCE);
  assert.equal((await recorded(page)).sounds.length, heardHere);
  await desk.evaluate(() => {
    document.hasFocus = () => false;
    window.dispatchEvent(new Event('blur'));
  });
  const gone = await friend.send(chat, 'still at your desk?');
  await eventually(async () => (await announced(gone)) > 0, PATIENCE);
  await elsewhere.close();
  await me.readUpTo(chat, gone);

  // In two tabs, an event is still announced once.
  const second = await context.newPage();
  await second.goto(`${base}/#/home/`);
  await second.locator(`[data-room-id="${lounge}"]`).waitFor(PATIENCE);
  await goHome(page);
  await page.locator(`[data-room-id="${lounge}"]`).waitFor(PATIENCE);
  const again = await stranger.sendEvent(lounge, 'm.room.message', {
    msgtype: 'm.text',
    body: 'and this',
    'm.mentions': { user_ids: [me.userId] },
  });
  const announcements = async () => {
    const both = await Promise.all([recorded(page), recorded(second)]);
    return both.flatMap(({ notifications }) => notifications.filter(hasTag(again))).length;
  };
  await eventually(async () => (await announcements()) > 0, PATIENCE);
  // Long enough for the slower tab to have asked, and to have been refused.
  await page.waitForTimeout(3000);
  assert.equal(await announcements(), 1);

  // The tabs remain connected to the same account. Refuse only notification
  // storage and locks so that the app can still use its account and settings.
  const restrictNotificationApis = (tab, hidden) =>
    tab.evaluate(
      (visibility) => {
        const originalGet = Storage.prototype.getItem;
        const originalSet = Storage.prototype.setItem;
        const locks = navigator.locks;
        const originalRequest = locks.request;
        const denied = () => new DOMException('Refused by browser', 'SecurityError');
        const notificationKey = (key) => /^notificationDeliver(?:yRecords|ies):/.test(key);
        Storage.prototype.getItem = function getItem(key) {
          if (notificationKey(key)) throw denied();
          return originalGet.call(this, key);
        };
        Storage.prototype.setItem = function setItem(key, value) {
          if (notificationKey(key)) throw denied();
          originalSet.call(this, key, value);
        };
        locks.request = function request(name, ...args) {
          if (name.startsWith('dirac-notification:')) return Promise.reject(denied());
          return Reflect.apply(originalRequest, this, [name, ...args]);
        };
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          value: visibility,
        });
        document.hasFocus = () => false;
        const test = /** @type {any} */ (window);
        test.restoreNotificationApis = () => {
          Storage.prototype.getItem = originalGet;
          Storage.prototype.setItem = originalSet;
          locks.request = originalRequest;
          delete test.navigator.locks;
          delete test.document.visibilityState;
          delete test.document.hasFocus;
        };
      },
      hidden ? 'hidden' : 'visible'
    );

  await Promise.all([
    restrictNotificationApis(page, true),
    restrictNotificationApis(second, false),
  ]);
  const checkOnce = async (label, retrySound = false) => {
    const countSounds = async (tab) => (await recorded(tab)).sounds.length;
    const before = await Promise.all([countSounds(page), countSounds(second)]);
    if (retrySound) {
      await second.evaluate(() => {
        const test = /** @type {any} */ (window);
        test.rejectNotificationSound = true;
      });
    }
    const event = await stranger.sendEvent(lounge, 'm.room.message', {
      msgtype: 'm.text',
      body: `Mention with ${label}`,
      'm.mentions': { user_ids: [me.userId] },
    });
    const banners = async (tab) => (await recorded(tab)).notifications.filter(hasTag(event)).length;
    await eventually(async () => (await banners(page)) + (await banners(second)) > 0, PATIENCE);
    await page.waitForTimeout(3000);
    assert.deepEqual(await Promise.all([banners(page), banners(second)]), [0, 1], label);
    assert.deepEqual(
      await Promise.all([countSounds(page), countSounds(second)]),
      [before[0] + Number(retrySound), before[1] + 1],
      label
    );
  };
  await checkOnce('blocked storage and rejected locks');
  // The recorder counts attempts. The visible tab rejects its one attempt,
  // and the other plays the sound without showing a second banner.
  await checkOnce('rejected locks and blocked autoplay in the visible tab', true);
  for (const tab of [page, second]) {
    await tab.evaluate(() => {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    });
  }
  await checkOnce('blocked storage and missing locks');
  for (const tab of [page, second]) {
    await tab.evaluate(() => {
      const test = /** @type {any} */ (window);
      test.restoreNotificationApis();
    });
  }
  await second.close();

  // An isolated background tab still alerts when it is the only one open.
  await restrictNotificationApis(page, true);
  await page.evaluate(() => {
    const test = /** @type {any} */ (window);
    test.savedBroadcastChannel = window.BroadcastChannel;
    window.BroadcastChannel = undefined;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  });
  const beforeIsolated = (await recorded(page)).sounds.length;
  const isolated = await stranger.sendEvent(lounge, 'm.room.message', {
    msgtype: 'm.text',
    body: 'Mention with no tab coordination',
    'm.mentions': { user_ids: [me.userId] },
  });
  await eventually(async () => (await announced(isolated)) === 1, PATIENCE);
  assert.equal((await recorded(page)).sounds.length, beforeIsolated + 1);
  await page.evaluate(() => {
    const test = /** @type {any} */ (window);
    window.BroadcastChannel = test.savedBroadcastChannel;
    test.restoreNotificationApis();
  });

  // Reading everything clears the tab's icon. An unread room can open
  // at its read marker while the latest message is still below the viewport.
  await page.goto(`${base}/#/direct/${encodeURIComponent(chat)}/`);
  await page.getByTestId('timeline').getByText('ah, there you are').waitFor(PATIENCE);
  await page.goto(`${base}/#/home/${encodeURIComponent(lounge)}/`);
  await page
    .getByTestId('timeline')
    .getByText('Mention with no tab coordination', { exact: true })
    .waitFor(PATIENCE);
  const latest = page.getByText('Jump to Latest', { exact: true });
  await eventually(async () => {
    // It can go by itself before the click, once the end is on screen.
    if (await latest.isVisible()) await latest.click({ timeout: 2000 }).catch(() => undefined);
    return !/unread|highlight/.test(await icon());
  }, PATIENCE);

  // Deliver every notification for the first account while a different
  // account's Notifications are visible, and open the room at the message, in
  // its own account, on a click.
  const other = await device(homeserver, accounts[3]);
  const otherRoom = await other.createRoom({ name: 'Other account room' });
  await page.getByTestId('add-account-tab').click(PATIENCE);
  const dialog = page.getByTestId('add-account');
  await dialog.locator('input[name="usernameInput"]').fill(accounts[3].user);
  await dialog.locator('input[name="passwordInput"]').fill(accounts[3].password);
  await dialog.getByRole('button', { name: 'Sign In', exact: true }).click();
  await dialog.waitFor({ state: 'detached', ...PATIENCE });
  await page.locator(`[data-room-id="${otherRoom}"]`).waitFor(PATIENCE);
  await page.getByTestId('home-notifications').click(PATIENCE);
  await page.getByTestId('inbox-notifications').waitFor(PATIENCE);
  const priorSounds = (await recorded(page)).sounds.length;
  const background = await Promise.all(
    ['one', 'two'].map((suffix) =>
      stranger.sendEvent(lounge, 'm.room.message', {
        msgtype: 'm.text',
        body: `Background mention ${suffix}`,
        'm.mentions': { user_ids: [me.userId] },
      })
    )
  );
  await eventually(async () => {
    const { notifications, sounds } = await recorded(page);
    return background.every((id) => notifications.some(hasTag(id))) && sounds.length > priorSounds;
  }, PATIENCE);
  const delivered = await recorded(page);
  // They came together, and ring once.
  assert.equal(delivered.sounds.length, priorSounds + 1);
  for (const id of background) assert.equal(delivered.notifications.filter(hasTag(id)).length, 1);
  const clickNotification = (eventId) =>
    page.evaluate((tag) => {
      window.testNotifications.find((notification) => notification.tag === tag).onclick();
    }, `${me.userId}:${eventId}`);
  const openAt = async (roomId, eventId, text) => {
    await page.waitForFunction(
      ([account, room, event]) =>
        document.documentElement.dataset.account === account &&
        decodeURIComponent(window.location.hash).includes(`/${room}/${event}`),
      [me.userId, roomId, eventId],
      PATIENCE
    );
    await page
      .locator(`[data-message-id="${eventId}"]`)
      .getByText(text, { exact: true })
      .waitFor(PATIENCE);
  };
  await clickNotification(background[1]);
  await openAt(lounge, background[1], 'Background mention two');
  // And within the account that is open, another room's.
  await clickNotification(hello);
  await openAt(chat, hello, 'are you there?');

  const holdClaim = () =>
    page.evaluate(() => {
      const test = /** @type {any} */ (window);
      const locks = /** @type {any} */ (navigator.locks);
      const request = locks.request.bind(locks);
      test.testHoldClaim = {
        restore: () => {
          locks.request = request;
        },
      };
      locks.request = (name, ...args) => {
        if (!name.startsWith('dirac-notification:')) return request(name, ...args);
        return new Promise((resolve) => {
          test.testHoldClaim.release = () => {
            const finished = request(name, ...args);
            resolve(finished);
            return finished;
          };
        });
      };
    });
  const claimWaiting = () =>
    page.waitForFunction(
      () => {
        const test = /** @type {any} */ (window);
        return typeof test.testHoldClaim.release === 'function';
      },
      undefined,
      PATIENCE
    );
  const releaseClaim = () =>
    page.evaluate(() => {
      const { testHoldClaim } = /** @type {any} */ (window);
      testHoldClaim.restore();
      return testHoldClaim.release();
    });

  // Keep the tab claim in flight while switching away from its account.
  await goHome(page);
  await page.locator(`[data-room-id="${lounge}"]`).waitFor(PATIENCE);
  // What comes within a second of a ring has that one: past the last.
  await page.waitForTimeout(1200);
  await holdClaim();
  const beforeSwitch = (await recorded(page)).sounds.length;
  const pending = await stranger.sendEvent(lounge, 'm.room.message', {
    msgtype: 'm.text',
    body: 'Mention before switching accounts',
    'm.mentions': { user_ids: [me.userId] },
  });
  await claimWaiting();
  await page
    .locator(`[data-account="${other.userId}"] [data-testid="account-home"]`)
    .click(PATIENCE);
  await page.waitForFunction(
    (id) => document.documentElement.dataset.account === id,
    other.userId,
    PATIENCE
  );
  await releaseClaim();
  await eventually(
    async () => (await recorded(page)).notifications.some(hasTag(pending)),
    PATIENCE
  );
  assert.equal((await recorded(page)).sounds.length, beforeSwitch + 1);

  // The room can be read on another device or left while this tab waits
  // for its claim. Once sync applies the change, neither output may start.
  await page.locator(`[data-account="${me.userId}"] [data-testid="account-home"]`).click(PATIENCE);
  await page.waitForFunction(
    (id) => document.documentElement.dataset.account === id,
    me.userId,
    PATIENCE
  );
  await goHome(page);
  await page.mouse.move(900, 200);
  const cancelled = [];
  const sendMention = (room, label) =>
    friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body: `Mention waiting for ${label}`,
      'm.mentions': { user_ids: [me.userId] },
    });
  const checkCancelled = async (room, label, beforeRelease, send = sendMention) => {
    await holdClaim();
    const before = (await recorded(page)).sounds.length;
    const eventId = await send(room, label);
    await claimWaiting();
    await beforeRelease(eventId);
    await releaseClaim();
    cancelled.push({
      label,
      banners: await announced(eventId),
      sounds: (await recorded(page)).sounds.length - before,
    });
  };
  await checkCancelled(lounge, 'read', async (eventId) => {
    const badge = page.locator(`[data-room-id="${lounge}"] [data-testid="unread-badge"]`);
    await badge.waitFor(PATIENCE);
    await me.readUpTo(lounge, eventId);
    await badge.waitFor({ state: 'detached', ...PATIENCE });
  });
  const original = await friend.send(lounge, 'An editable message');
  await page.goto(`${base}/#/home/${encodeURIComponent(lounge)}/`);
  await page
    .getByTestId('timeline')
    .getByText('An editable message', { exact: true })
    .waitFor(PATIENCE);
  await goHome(page);
  const addedMention = {
    msgtype: 'm.text',
    body: 'Mention added by an edit',
    'm.mentions': { user_ids: [me.userId] },
  };
  await checkCancelled(
    lounge,
    'read through edit',
    async () => {
      const badge = page.locator(`[data-room-id="${lounge}"] [data-testid="unread-badge"]`);
      await badge.waitFor(PATIENCE);
      const newer = await friend.send(lounge, 'Message after the edit');
      // A fully-read marker applies to the main timeline, without an unthreaded receipt.
      await me.post(`/rooms/${encodeURIComponent(lounge)}/read_markers`, { 'm.fully_read': newer });
      await badge.waitFor({ state: 'detached', ...PATIENCE });
    },
    (room) =>
      friend.sendEvent(room, 'm.room.message', {
        ...addedMention,
        body: `* ${addedMention.body}`,
        'm.new_content': addedMention,
        'm.relates_to': { rel_type: 'm.replace', event_id: original },
      })
  );
  await checkCancelled(doorstep, 'leave', async () => {
    await me.post(`/rooms/${encodeURIComponent(doorstep)}/leave`, {});
    await page.locator(`[data-room-id="${doorstep}"]`).waitFor({ state: 'detached', ...PATIENCE });
  });
  assert.deepEqual(cancelled, [
    { label: 'read', banners: 0, sounds: 0 },
    { label: 'read through edit', banners: 0, sounds: 0 },
    { label: 'leave', banners: 0, sounds: 0 },
  ]);

  // The settings have the notification page back, with its levels.
  await openSettings(page, 'Notifications');
  await settingRow(page, 'notifyHere').waitFor(PATIENCE);
  await settingRow(page, 'levels').waitFor(PATIENCE);

  assert.deepEqual(errors, []);
};

try {
  const context = await browser.newContext();
  await onlyOurs(context);
  await context.addInitScript(() => {
    window.testNotifications = [];
    window.testSounds = [];
    class RecordedNotification {
      static permission = 'granted';

      static requestPermission = async () => 'granted';

      constructor(title, options) {
        Object.assign(this, { title, ...options });
        const test = /** @type {any} */ (window);
        const reject = test.rejectNotificationBanner;
        test.rejectNotificationBanner = false;
        if (!reject) window.testNotifications.push(this);
        queueMicrotask(() => {
          const notification = /** @type {Notification} */ (/** @type {unknown} */ (this));
          if (reject) notification.onerror?.(new Event('error'));
          else notification.onshow?.(new Event('show'));
        });
      }

      close() {
        this.closed = true;
      }
    }
    window.Notification = /** @type {any} */ (RecordedNotification);
    HTMLMediaElement.prototype.play = function play() {
      window.testSounds.push(this.currentSrc || this.querySelector('source')?.src || '');
      const test = /** @type {any} */ (window);
      if (test.rejectNotificationSound) {
        test.rejectNotificationSound = false;
        return Promise.reject(new DOMException('Refused by browser', 'NotAllowedError'));
      }
      return Promise.resolve();
    };
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    await run(context, page);
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const state = await recorded(page).catch(() => undefined);
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1200)].join(': '));
    console.error(['RECORDED', JSON.stringify(state)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines.map((line) => line.slice(0, 300))].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      messages: true,
      poll: true,
      invites: true,
      tabs: true,
      icon: true,
      avatars: true,
    })
  );
  await context.close();
} finally {
  await browser.close();
}
