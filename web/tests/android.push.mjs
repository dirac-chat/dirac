// Proves Android notifications through the real push path: the app gets a
// Firebase token, each account's homeserver keeps a pusher with Dirac's
// gateway, and a message sent while Dirac is not running reaches the phone
// through the gateway and Firebase and shows as a notification:
//
// - the app closed (its process ended), and swiped away from Recents;
// - the device idle (Doze);
// - after a reboot, before the app was opened again;
// - two accounts, each told of its own direct chat;
// - the picture Android draws beside a message, of the sender in a direct
//   chat, and of a group room and each sender in it, read from the screen;
// - with ANDROID_TEST_NOTIFICATION_ARTWORK, the sender and conversation
//   icons the notification holds, including an initial tile;
// - a mention in a group room;
// - a person blocked from mentioning the account (on another device, while
//   the app is closed): their mention shows nothing and no red count, while
//   another person's mention is told; in a direct chat their message is told
//   as an ordinary one; once allowed again their mention is told again,
//   also when the setting cannot be read then, without waiting for it
//   (ANDROID_TEST_BLOCKED_MENTIONS=only runs this case alone);
// - what a message hides as a spoiler reads "Spoiler", wherever it starts and
//   ends (ANDROID_TEST_SPOILERS=only runs this case alone);
// - an encrypted message the phone cannot read: told without its text;
// - with ANDROID_TEST_SENDER (the built `push_test_sender` example of
//   dirac-core, a client that encrypts): an encrypted message whose key the
//   phone gets with it, shown with its text; and one whose key the suite
//   holds back, told without its text and then shown with it once the key
//   came;
// - a message deleted before its push arrived: nothing shown;
// - a chat the account reads on another device as it is written: nothing
//   posted, not even for a moment, and what it showed before goes;
// - an invitation to each account;
// - a room becomes read when its message is on screen (after a tap on its
//   notification, from a closed app and from one in the background), and
//   stays unread when the launcher opens the app in another room;
// - a tap opens the right account at the room and the message;
// - with the debug push receiver, a push that came at a lower priority than
//   it was sent with is noted for Copy Diagnostics.
//
// Needs a test build with Firebase (`src-tauri/google-services.json` for its
// application ID) installed on the device adb sees (ANDROID_SERIAL), on an
// image with Google Play services, the homeserver reachable from the device
// (adb reverse) and from the homeserver the internet (the gateway), and
// three accounts in DIRAC_TEST_ACCOUNTS: two signed in on the phone, one
// that writes to them. It clears the app's data first and reboots the
// device once.

import { rawSignIn } from './support/rawLink.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createInterface } from 'node:readline';
import { _android as android } from 'playwright-core';
import { openShade, pictureDrawn } from './support/drawnNotification.mjs';
import { continueForNow, device, png, signInPrompt } from './support/homeserver.mjs';
import { scrubber } from './support/scrub.mjs';
import { androidDevices } from './support/androidDevice.mjs';
import { logOut } from './support/openSettings.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 3) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and three DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const GATEWAY = 'https://push.dirac.chat/_matrix/push/v1/notify';
const senderProgram = process.env.ANDROID_TEST_SENDER;
const compatibility = process.env.ANDROID_TEST_COMPAT === '1';
// Artwork uses the shell-protected receiver compiled into test APKs.
const testArtwork = process.env.ANDROID_TEST_NOTIFICATION_ARTWORK === '1';
const artworkOnly = process.env.ANDROID_TEST_NOTIFICATION_ARTWORK === 'only';
/** Only the messages whose key comes late, this many times. */
const lateKeysOnly = Number(process.env.ANDROID_TEST_LATE_KEYS ?? 0);
const blockedMentionsOnly = process.env.ANDROID_TEST_BLOCKED_MENTIONS === 'only';
const spoilersOnly = process.env.ANDROID_TEST_SPOILERS === 'only';
// A fresh install of this APK first (uninstalled before), and this one
// installed over it once its accounts are signed in, before the first
// message comes with the app closed: what an earlier build kept must serve.
const freshInstall = process.env.ANDROID_TEST_INSTALL;
const upgradeTo = process.env.ANDROID_TEST_UPGRADE_TO;
const PATIENCE = 90_000;
/** How long a push may take through the gateway and Firebase. */
const DELIVERY = 120_000;

const adb = (...args) =>
  execFileSync('adb', [...(serial ? ['-s', serial] : []), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // The system log runs to many megabytes.
    maxBuffer: 256 * 1024 * 1024,
  }).toString();
const shell = (command) => adb('shell', command).trim();
const pid = () => {
  try {
    return shell(`pidof ${pkg}`);
  } catch {
    return '';
  }
};
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const until = async (what, check, timeout = PATIENCE) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    let value;
    try {
      // eslint-disable-next-line no-await-in-loop
      value = await check();
    } catch {
      value = undefined;
    }
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    // eslint-disable-next-line no-await-in-loop
    await sleep(500);
  }
};

const findPhone = async () => {
  const phones = await androidDevices(android);
  return serial ? phones.find((one) => one.serial() === serial) : phones[0];
};
let phone = await findPhone();
assert.ok(phone, 'no Android device');

/** The app's page in the process running now, once it has loaded. */
const attach = async () => {
  const current = await until("the app's process", async () => Number(pid()));
  const page = await until("the app's page", async () => {
    const webview = phone
      .webViews()
      .filter((view) => view.pkg() === pkg && view.pid() === current)
      .at(-1);
    return webview ? webview.page() : undefined;
  });
  await page.waitForFunction(() => document.readyState === 'complete', null, {
    timeout: PATIENCE,
  });
  return page;
};

/** Signs `account` in through the backend, as the login screen does. */
const signIn = (page, account) => rawSignIn(page, homeserver, account);

/** Dirac's notifications Android lists now, one record each. */
const records = () =>
  shell('dumpsys notification --noredact')
    .split(/\n(?=\s*NotificationRecord\()/)
    .filter((record) => record.includes(`pkg=${pkg}`));
const { scrub } = scrubber(homeserver);
/** What the phone logged of pushes since the case began, for a failure. */
const pushLog = () =>
  adb('logcat', '-d')
    .split('\n')
    .filter((line) =>
      /a push was handled|a notification's picture|Failed to decrypt|FirebaseInstanceIdReceiver|DiracPushWakeService|notification was not/.test(
        line
      )
    )
    .slice(-15)
    .map((line) => scrub(line))
    .join('\n');
const shown = (what, match, timeout = DELIVERY) =>
  until(what, async () => records().find(match), timeout).catch((error) => {
    console.log(`what the phone did:\n${pushLog() || '(nothing)'}`);
    throw error;
  });
const roomRecord = (user, room) => (record) => record.includes(`tag=room|${user}|${room}`);
const saying = (text) => (record) => record.includes(text);
const results = [];
const passed = (label) => {
  results.push(label);
  console.log(label);
};

const artwork = (account, room) => {
  const tag = `room|${account}|${room}`;
  const quoted = `'${tag.replaceAll("'", "'\\''")}'`;
  const answer = shell(
    `am broadcast -n ${pkg}/chat.dirac.DiracDebugPushReceiver -a chat.dirac.DEBUG_NOTIFICATION_ARTWORK --es tag ${quoted}`
  );
  assert.doesNotMatch(answer, /Error:|SecurityException/, 'the test artwork receiver is available');
  const data = answer.match(/data="(\{.*\})"/)?.[1];
  return data ? JSON.parse(data) : undefined;
};

const expectArtwork = async (label, account, room, sender, conversation) => {
  const matches = (icon, color) =>
    icon?.type === 5 &&
    [65536, 256, 1].every(
      (channel, i) => Math.abs((Math.floor(icon.pixel / channel) % 256) - color[i]) <= 4
    );
  let observed;
  const actual = await until(
    label,
    async () => {
      observed = artwork(account, room);
      if (matches(observed?.sender, sender) && matches(observed?.conversation, conversation)) {
        return observed;
      }
      return undefined;
    },
    15_000
  ).catch((error) => {
    if (!observed) {
      throw new Error(`${error.message}; the artwork inspector returned no notification`);
    }
    throw new Error(
      `${error.message}; icon samples: ${JSON.stringify({
        sender: observed?.sender,
        conversation: observed?.conversation,
      })}`
    );
  });
  assert.ok(actual, 'the posted notification exposes its artwork');
  assert.equal(actual.publicIcon, false, 'no artwork in the public version');
  assert.equal(actual.publicMessages, false, 'no sender in the public version');
  passed(label);
  return actual.key;
};

/** The picture is on the screen: one the notification only holds shows no one anything. */
const expectDrawn = async (label, text, color, options) => {
  const shots = process.env.ANDROID_TEST_SCREENSHOTS;
  const name = `${shots}/drawn-${label.replace(/\W+/g, '-')}.png`;
  const save = shots ? (screen) => writeFileSync(name, screen) : undefined;
  const count = await pictureDrawn({ serial, save }, text, color, options).catch((error) => {
    console.log(`what the phone did:\n${pushLog() || '(nothing)'}`);
    throw error;
  });
  passed(`drawn: ${label} (${count} pixels)`);
};

/** Ends the app's process the way Android does for an app in the background. */
const close = async () => {
  shell('input keyevent KEYCODE_HOME');
  await until('the process to end', async () => {
    shell(`am kill ${pkg}`);
    return !pid();
  });
};

/** Each case starts with the app's process ended, as in a pocket. */
const closeIfRunning = async () => {
  if (pid()) await close();
  // What each case's push did shows in the log from here on.
  adb('logcat', '-c');
};

/** How Firebase delivered the case's push, which the app logs. */
const priority = () =>
  adb('logcat', '-d').includes('push received high=true') ? 'high' : 'normal';

/** The homeserver's port, which the device reaches through adb reverse. */
const reversePort = new URL(homeserver).port;
const awake = () => {
  shell('input keyevent KEYCODE_WAKEUP');
  shell('wm dismiss-keyguard');
};

/**
 * Between the phone and the homeserver: passes everything on, as `route`
 * says for each request: at once (0), after so many milliseconds, never
 * ('stall', until the proxy closes) or refused ('fail', with a 400 the
 * client does not try again). `counted` counts the late, stalled and
 * refused ones.
 */
const between = async (route) => {
  const target = new URL(homeserver);
  const counted = { late: 0, stalled: 0, failed: 0 };
  const stalled = new Set();
  const server = createServer((request, response) => {
    const pass = () => {
      const onward = httpRequest(
        {
          host: target.hostname,
          port: target.port,
          method: request.method,
          path: request.url,
          headers: request.headers,
        },
        (answer) => {
          response.writeHead(answer.statusCode, answer.headers);
          answer.pipe(response);
        }
      );
      onward.on('error', () => response.destroy());
      response.on('close', () => onward.destroy());
      request.pipe(onward);
    };
    const way = route(request);
    if (way === 'stall') {
      counted.stalled += 1;
      stalled.add(response);
      response.on('close', () => stalled.delete(response));
    } else if (way === 'fail') {
      counted.failed += 1;
      request.resume();
      response
        .writeHead(400, { 'content-type': 'application/json' })
        .end('{"errcode":"M_UNKNOWN","error":"refused by the test"}');
    } else if (way > 0) {
      counted.late += 1;
      setTimeout(pass, way);
    } else pass();
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'the proxy listens');
  adb('reverse', `tcp:${reversePort}`, `tcp:${address.port}`);
  return {
    counted,
    close: () => {
      adb('reverse', `tcp:${reversePort}`, `tcp:${reversePort}`);
      stalled.forEach((response) => response.destroy());
      server.close();
      server.closeAllConnections();
    },
  };
};

/** `between`, with thumbnails only after `wait`: a picture comes well after its message. */
const latePictures = (wait) =>
  between((request) => (request.url.includes('/media/thumbnail/') ? wait : 0));

/**
 * Between the sender and the homeserver: passes everything on, except that
 * while `hold` is set it keeps the encrypted to-device messages (the room
 * keys) back, answering the sender as if they were sent, until `release`.
 */
const keyHolder = async () => {
  const held = [];
  const holder = { hold: false, held };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', async () => {
      const body = new Uint8Array(Buffer.concat(chunks));
      /** @type {Record<string, string>} */
      const headers = {};
      Object.entries(request.headers).forEach(([name, value]) => {
        if (name !== 'host' && name !== 'content-length' && typeof value === 'string') {
          headers[name] = value;
        }
      });
      if (
        holder.hold &&
        request.method === 'PUT' &&
        request.url.startsWith('/_matrix/client/v3/sendToDevice/m.room.encrypted/')
      ) {
        held.push({ method: request.method, url: request.url, headers, body });
        response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      try {
        const answer = await fetch(new URL(request.url, homeserver), {
          method: request.method,
          headers,
          body: ['GET', 'HEAD'].includes(request.method) ? undefined : body,
        });
        response
          .writeHead(answer.status, {
            'content-type': answer.headers.get('content-type') ?? 'application/json',
          })
          .end(Buffer.from(await answer.arrayBuffer()));
      } catch {
        response.writeHead(502).end();
      }
    });
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'the key holder listens');
  holder.url = `http://127.0.0.1:${address.port}`;
  holder.release = async () => {
    holder.hold = false;
    // In the order the sender sent them.
    await held.splice(0).reduce(
      (before, { method, url, headers, body }) =>
        before.then(async () => {
          const answer = await fetch(new URL(url, homeserver), { method, headers, body });
          assert.ok(answer.ok, `a held room key was refused: ${answer.status}`);
        }),
      Promise.resolve()
    );
  };
  holder.close = () => server.close();
  holder.holdKeys = () => {
    holder.hold = true;
  };
  return holder;
};

/** The encrypting sender, signed in as `account` through `url`. */
const startSender = async (url, { user, password }) => {
  const child = spawn(senderProgram, [], {
    env: {
      ...process.env,
      DIRAC_SENDER_HOMESERVER: url,
      DIRAC_SENDER_USER: user,
      DIRAC_SENDER_PASSWORD: password,
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const answers = [];
  const waiting = [];
  createInterface({ input: child.stdout }).on('line', (line) => {
    const next = waiting.shift();
    if (next) next(line);
    else answers.push(line);
  });
  const answer = () =>
    answers.length
      ? Promise.resolve(answers.shift())
      : new Promise((resolve) => {
          waiting.push(resolve);
        });
  assert.equal(await answer(), 'ready', 'the sender started');
  return {
    send: async (room, text) => {
      child.stdin.write(`send ${room} ${text}\n`);
      const said = await answer();
      assert.match(said, /^sent \$/, `the sender sent: ${said}`);
      return said.slice('sent '.length);
    },
    stop: () => {
      child.stdin.end('quit\n');
    },
  };
};

const [mine, second, writer] = await Promise.all(
  accounts.slice(0, 3).map((a) => device(homeserver, a))
);

/**
 * Answers what a fresh install asks before the rooms show, as a person does
 * once: each sign-in's verification prompt with "Continue for now", and
 * whether media loads on mobile data with "Always". While either covers a
 * room, nothing in it is read.
 */
const clearPrompts = async (page) => {
  const media = page.getByText('When should pictures and videos load automatically?');
  const shows = (locator) =>
    locator
      .first()
      .waitFor({ state: 'visible', timeout: 8_000 })
      .then(() => true)
      .catch(() => false);
  for (let answered = 0; answered < 4; answered += 1) {
    /* eslint-disable no-await-in-loop */
    if (await shows(signInPrompt(page))) {
      await continueForNow(page, { timeout: PATIENCE });
    } else if (await shows(media)) {
      await page.getByRole('button', { name: 'Always', exact: true }).click({ timeout: PATIENCE });
      await media.waitFor({ state: 'hidden', timeout: PATIENCE });
    } else {
      return;
    }
    /* eslint-enable no-await-in-loop */
  }
};

/**
 * Taps the notification that says `text` in the shade: woken and unlocked,
 * the shade opened afresh on each try (after a reboot it can open on the
 * lock screen's short form first).
 */
const tapInShade = async (text) => {
  await until(
    'the notification in the shade',
    async () => {
      awake();
      await openShade(adb);
      await sleep(1_500);
      shell('uiautomator dump /sdcard/dirac-ui.xml');
      const node = shell('cat /sdcard/dirac-ui.xml')
        .split('<node ')
        .find((n) => n.includes(` text="`) && new RegExp(` text="[^"]*${text}[^"]*"`).test(n));
      const bounds = node && /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
      if (!bounds) return false;
      const [x1, y1, x2, y2] = bounds.slice(1).map(Number);
      shell(`input tap ${Math.round((x1 + x2) / 2)} ${Math.round((y1 + y2) / 2)}`);
      return true;
    },
    60_000
  );
};

/** The page shows `room` at `event`, and the message `text` on screen. */
const opensAt = async (page, room, event, text) => {
  await until(
    'the tapped room and message',
    () =>
      page.evaluate(
        ([r, e]) => {
          const at = decodeURIComponent(window.location.hash);
          return at.includes(r) && at.includes(e);
        },
        [room, event]
      ),
    PATIENCE
  );
  await page.getByTestId('timeline').getByText(text).waitFor({ timeout: PATIENCE });
};

/**
 * The event the account's public read receipt in `room` names, as another
 * member's client (`viewer`) sees it.
 */
const receiptOf = async (viewer, room, user) => {
  const filter = encodeURIComponent(
    JSON.stringify({
      room: {
        rooms: [room],
        timeline: { limit: 1 },
        state: { types: [] },
        account_data: { types: [] },
      },
      presence: { types: [] },
      account_data: { types: [] },
    })
  );
  const sync = await viewer.get(`/sync?timeout=0&filter=${filter}`);
  let read;
  (sync.rooms?.join?.[room]?.ephemeral?.events ?? [])
    .filter((event) => event.type === 'm.receipt')
    .forEach((event) =>
      Object.entries(event.content).forEach(([id, kinds]) => {
        if (kinds['m.read']?.[user]) read = id;
      })
    );
  return read;
};

/** What the page shows of `room` of `account`: its row, and the account's Home tile badge. */
const unreadShown = (page, account, room) =>
  page.evaluate(
    ([acc, r]) => {
      const row = document.querySelector(`[data-room-id="${r}"]`);
      const group = document.querySelector(`[data-testid="account-group"][data-account="${acc}"]`);
      const badge = group?.querySelector(
        ':is([data-testid="home-tab"], [data-testid="account-home"]) [data-testid="unread-badge"]'
      );
      return {
        row: row ? row.getAttribute('data-highlight') === 'true' : undefined,
        badge: badge ? Number(badge.getAttribute('data-count')) : 0,
      };
    },
    [account, room]
  );

/**
 * The room list of what the page shows, from a room on a phone. Under an
 * open room the list stays in the page, inert.
 */
const toList = async (page, room) => {
  const usable = () =>
    page.evaluate((r) => {
      const row = document.querySelector(`[data-room-id="${r}"]`);
      return !!row && !row.closest('[inert]') && row.getClientRects().length > 0;
    }, room);
  if (await usable()) return;
  // The room header's Back, which opens the list on a phone. (Android's
  // Back leaves the app from a room a notification opened.)
  await page
    .getByRole('button', { name: 'Back', exact: true })
    .first()
    .click({ timeout: PATIENCE });
  await until('the room list after Back', usable, PATIENCE);
};

/** Opens `room` of the account on screen from its room list. */
const openRoom = async (page, room) => {
  await toList(page, room);
  await page.locator(`[data-room-id="${room}"]`).click({ timeout: PATIENCE });
  await until('the room open', () =>
    page.evaluate((r) => decodeURIComponent(window.location.hash).includes(r), room)
  );
};

/** What the account itself shows of its read state in `room`, for a failure. */
const readState = async (page, own, room, event) => {
  const filter = encodeURIComponent(
    JSON.stringify({
      room: { rooms: [room], timeline: { limit: 3 }, state: { types: [] } },
      presence: { types: [] },
      account_data: { types: [] },
    })
  );
  const sync = await own.get(`/sync?timeout=0&filter=${filter}`);
  const joined = sync.rooms?.join?.[room] ?? {};
  const receipts = {};
  (joined.ephemeral?.events ?? [])
    .filter((e) => e.type === 'm.receipt')
    .forEach((e) =>
      Object.entries(e.content).forEach(([id, kinds]) =>
        Object.entries(kinds).forEach(([kind, users]) => {
          if (users[own.userId]) receipts[kind] = id === event ? 'the message' : 'another event';
        })
      )
    );
  const marker = (joined.account_data?.events ?? []).find((e) => e.type === 'm.fully_read');
  let fullyRead = 'none';
  if (marker) fullyRead = marker.content.event_id === event ? 'the message' : 'another event';
  return {
    receipts,
    fullyRead,
    counts: joined.unread_notifications,
    page: await unreadShown(page, own.userId, room).catch(() => 'no page'),
    notification: records().some(roomRecord(own.userId, room)),
  };
};

const isRead = async (page, account, room, event, how) => {
  const own = account === mine.userId ? mine : second;
  await until(
    `the read receipt (${how})`,
    async () => (await receiptOf(writer, room, account)) === event,
    PATIENCE
  ).catch(async (error) => {
    console.log(`read state (${how}): ${JSON.stringify(await readState(page, own, room, event))}`);
    const covers = await page.evaluate(() =>
      [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-testid]')]
        .filter(
          (el) =>
            el.matches('[role="dialog"], [aria-modal="true"]') ||
            /dialog|modal|prompt|sheet|overlay/i.test(el.getAttribute('data-testid') ?? '')
        )
        .map(
          (el) =>
            `${el.tagName}:${el.getAttribute('data-testid') ?? el.getAttribute('role')}:${(
              el.textContent ?? ''
            )
              .trim()
              .slice(0, 60)}`
        )
    );
    console.log(`what covers the room (${how}): ${JSON.stringify(covers)}`);
    if (process.env.ANDROID_TEST_SCREENSHOTS) {
      adb('shell', 'screencap -p /sdcard/dirac-read.png');
      adb(
        'pull',
        '/sdcard/dirac-read.png',
        `${process.env.ANDROID_TEST_SCREENSHOTS}/read-${how.replace(/\W+/g, '-')}.png`
      );
    }
    // Whether opening the room from the list reads it, for the report.
    await toList(page, room);
    await page.locator(`[data-room-id="${room}"]`).click({ timeout: PATIENCE });
    await sleep(15_000);
    console.log(
      `read state after opening the room from the list (${how}): ${JSON.stringify(
        await readState(page, own, room, event)
      )}`
    );
    throw error;
  });
  await until(
    `the room's notifications gone (${how})`,
    async () => !records().some(roomRecord(account, room)),
    PATIENCE
  );
  await toList(page, room);
  const shownNow = await until(
    `the room read in the list and on the rail (${how})`,
    async () => {
      const now = await unreadShown(page, account, room);
      return now.row === false && now.badge === 0 && now;
    },
    PATIENCE
  ).catch(async (error) => {
    console.log(`the page (${how}): ${JSON.stringify(await unreadShown(page, account, room))}`);
    throw error;
  });
  passed(
    `read (${how}): receipt seen by the sender, notifications gone, count gone (${JSON.stringify(
      shownNow
    )})`
  );
};

/** The page settled somewhere other than `room`; says where. */
const elsewhere = async (page, room, how, tapped) => {
  await page.waitForFunction(() => document.readyState === 'complete', null, { timeout: PATIENCE });
  await sleep(5_000);
  const at = await page.evaluate(() => decodeURIComponent(window.location.hash));
  const launched = shell('dumpsys activity activities')
    .split('\n')
    .filter((line) => /intent=|Intent \{/.test(line) && line.includes(pkg))
    .map((line) => (line.includes('OPEN_NOTIFICATION') ? 'a notification tap' : 'the launcher'))
    .slice(0, 2);
  assert.ok(
    !at.includes(room),
    `the launcher opened the unread room itself (${how}; at the earlier tapped message: ${at.includes(
      tapped
    )}; the task's intents: ${launched.join(', ')})`
  );
  const where = at.includes('/home/') ? 'Home' : 'another room or view';
  console.log(`${how}: the app opened at ${where}`);
};

const pusherOf = (who) => async () => {
  const { pushers } = await who.get('/pushers');
  return pushers.find(
    (pusher) => pusher.app_id === pkg && pusher.data?.url === GATEWAY && pusher.data?.tag
  );
};

const checkCompatibility = async () => {
  const room = await writer.createRoom({
    name: 'Trail crew',
    preset: 'private_chat',
    invite: [mine.userId],
  });
  await mine.join(room);
  await writer.send(room, 'Meet at the trailhead');
  const notificationRoom = await writer.createRoom({
    name: 'Maps',
    preset: 'private_chat',
    invite: [mine.userId],
  });
  await mine.join(notificationRoom);
  /** @type {[number, number, number]} */
  const roomColor = [191, 55, 231];
  /** @type {[number, number, number]} */
  const senderColor = [235, 190, 18];
  await writer.setState(notificationRoom, 'm.room.avatar', '', {
    url: await writer.upload(png(96, roomColor)),
  });
  await writer.setState(notificationRoom, 'm.room.member', writer.userId, {
    membership: 'join',
    displayname: 'Trail guide',
    avatar_url: await writer.upload(png(96, senderColor)),
  });

  shell(`pm clear ${pkg}`);
  if (Number(shell('getprop ro.build.version.sdk')) >= 33) {
    shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  }
  shell(`am start -n ${pkg}/.MainActivity`);
  const page = await attach();
  const username = page.locator('input[name="usernameInput"]');
  await username.waitFor({ timeout: PATIENCE });
  passed('launch: sign-in screen');
  await page.evaluate((server) => {
    window.location.hash = `#/login/${encodeURIComponent(server)}/`;
  }, homeserver);
  await page.waitForFunction(
    (server) =>
      Array.from(document.querySelectorAll('input')).some((input) => input.value === server) &&
      !document.body.innerText.includes('Looking for the homeserver') &&
      !document.querySelector('[aria-label="Looking for the homeserver…"]'),
    homeserver,
    { timeout: PATIENCE }
  );
  await username.fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await clearPrompts(page);
  await page.locator(`[data-room-id="${room}"]`).waitFor({ timeout: PATIENCE });
  await page.locator(`[data-room-id="${notificationRoom}"]`).waitFor({ timeout: PATIENCE });
  passed('sign-in: room list loaded');

  await openRoom(page, room);
  await page
    .getByTestId('timeline')
    .getByText('Meet at the trailhead')
    .waitFor({ timeout: PATIENCE });
  shell('input keyevent KEYCODE_BACK');
  await page.getByTestId('timeline').waitFor({ state: 'detached', timeout: PATIENCE });
  await page.locator(`[data-room-id="${room}"]`).waitFor({ timeout: PATIENCE });
  passed('room: message history loaded and Android Back returned to the room list');
  await openRoom(page, room);
  const text = 'On my way';
  await page.locator('[data-editable-name="RoomInput"]').click({ timeout: PATIENCE });
  await page.keyboard.type(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click({ timeout: PATIENCE });
  await until('the sent message on the homeserver', async () =>
    (
      await writer.latest(room)
    ).some((event) => event.sender === mine.userId && event.content?.body === text)
  );
  passed('send: another client received the message');

  await until('a pusher from a Firebase token', pusherOf(mine), 180_000);
  await closeIfRunning();
  const incoming = 'Bring a map';
  await writer.sendEvent(notificationRoom, 'm.room.message', {
    msgtype: 'm.text',
    body: incoming,
    'm.mentions': { user_ids: [mine.userId] },
  });
  await shown('a message with the app closed', saying(incoming));
  passed(`closed: notification shown (push: ${priority()} priority)`);
  // Android 10 draws who said it; later ones the room itself.
  const sdk = Number(shell('getprop ro.build.version.sdk'));
  await expectDrawn('room', incoming, sdk < 30 ? senderColor : roomColor);
  await tapInShade(incoming);
  const opened = await attach();
  await opened.waitForFunction(
    (target) => decodeURIComponent(window.location.hash).includes(target),
    notificationRoom,
    { timeout: PATIENCE }
  );
  await opened.getByTestId('timeline').getByText(incoming).waitFor({ timeout: PATIENCE });
  passed('tap: opened the room at the message');
};

const staysUnread = async (page, account, room, event, how) => {
  // Long enough for a read to have been sent.
  await sleep(10_000);
  const receipt = await receiptOf(writer, room, account);
  assert.notEqual(receipt, event, `read without being seen (${how})`);
  assert.ok(
    records().some(roomRecord(account, room)),
    `the notification went without a read (${how})`
  );
  passed(`not read (${how}): no receipt for it, its notification stays`);
};

const cases = async (holder, sender) => {
  if (freshInstall) {
    try {
      adb('uninstall', pkg);
    } catch {
      // Not installed.
    }
    adb('install', freshInstall);
    passed('installed fresh');
  }
  shell(`pm clear ${pkg}`);
  if (Number(shell('getprop ro.build.version.sdk')) >= 33) {
    shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  }
  shell(`am start -n ${pkg}/.MainActivity`);
  let page = await attach();
  // The login screen is up: the page has made its own connection, which on a
  // busy machine came after the sign-in's and took its place.
  await page.locator('input').first().waitFor({ timeout: PATIENCE });
  const me = await signIn(page, accounts[0]);
  const other = await signIn(page, accounts[1]);
  assert.equal(me, mine.userId);
  assert.equal(other, second.userId);
  await page.reload();
  await clearPrompts(page);

  // Firebase gave the app a token, and each account's homeserver keeps a
  // pusher with it for Dirac's gateway.
  const ours = await until('a pusher from a Firebase token', pusherOf(mine), 180_000);
  await until("the second account's pusher", pusherOf(second), 60_000);
  assert.equal(ours.data.format, 'event_id_only');
  passed('firebase: the app has a token; both accounts keep a pusher with the gateway');

  // A direct chat is one by the account's own `m.direct`, as Dirac writes
  // it when the invitation is accepted there.
  const directs = new Map();
  const listDirect = async (who, room) => {
    const list = directs.get(who) ?? {};
    list[writer.userId] = [...(list[writer.userId] ?? []), room];
    directs.set(who, list);
    await who.setAccountData('m.direct', list);
  };
  const directWith = async (who, encrypted = false) => {
    const room = await writer.createRoom({
      preset: 'trusted_private_chat',
      is_direct: true,
      invite: [who.userId],
      initial_state: encrypted
        ? [
            {
              type: 'm.room.encryption',
              state_key: '',
              content: { algorithm: 'm.megolm.v1.aes-sha2' },
            },
          ]
        : [],
    });
    await who.join(room);
    await listDirect(who, room);
    return room;
  };
  const direct = await directWith(mine);
  const directOther = await directWith(second);
  // Somewhere else for the second account to be.
  const elsewhereOther = await directWith(second);
  // Stays unread while another chat of the account is read elsewhere.
  const unopened = await directWith(mine);
  const group = await writer.createRoom({
    preset: 'private_chat',
    name: 'Trail crew',
    invite: [mine.userId],
  });
  await mine.join(group);
  // Group rooms for blocked mentions: one only the writer mentions the account
  // in, one where the second account mentions it.
  const scree = await writer.createRoom({
    preset: 'private_chat',
    name: 'Scree slope',
    invite: [mine.userId],
  });
  await mine.join(scree);
  const ridge = await writer.createRoom({
    preset: 'private_chat',
    name: 'Ridge team',
    invite: [mine.userId, second.userId],
  });
  await Promise.all([mine.join(ridge), second.join(ridge)]);
  const sealed = await writer.createRoom({
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [mine.userId],
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  await mine.join(sealed);
  await listDirect(mine, sealed);
  // A room for each message whose key comes late: the next of a session has it.
  const sealedLater = [];
  for (let left = senderProgram ? lateKeysOnly || 3 : 0; left > 0; left -= 1) {
    // eslint-disable-next-line no-await-in-loop
    sealedLater.push(await directWith(mine, true));
  }
  /** @type {[number, number, number]} */
  const firstColor = [235, 190, 18];
  /** @type {[number, number, number]} */
  const secondColor = [17, 195, 115];
  /** @type {[number, number, number]} */
  const roomColor = [191, 55, 231];
  // The icons the notification holds need the receiver of a debug build;
  // what Android draws is read from the screen of any.
  const withArtwork = testArtwork || artworkOnly;
  const memberAvatar = (room, avatarUrl) =>
    writer.setState(room, 'm.room.member', writer.userId, {
      membership: 'join',
      displayname: 'Trail guide',
      ...(avatarUrl ? { avatar_url: avatarUrl } : {}),
    });
  const [firstAvatar, secondPicture, roomPicture] = await Promise.all(
    [firstColor, secondColor, roomColor].map((color) => writer.upload(png(96, color)))
  );
  await Promise.all([
    memberAvatar(direct, firstAvatar),
    memberAvatar(directOther, secondPicture),
    memberAvatar(group),
    writer.setState(group, 'm.room.avatar', '', { url: roomPicture }),
  ]);
  // The app takes in the new rooms before it goes.
  await sleep(8_000);
  if (upgradeTo) {
    adb('install', '-r', '-d', upgradeTo);
    passed('upgrade: installed over the signed-in earlier build, not opened since');
  }

  // A message's key held back: told without its text, then with it once the
  // key came (with the next message's push, after which Android may end the
  // app at once).
  const lateKeys = async () => {
    const stayed = [];
    for (let index = 0; index < sealedLater.length; index += 1) {
      const room = sealedLater[index];
      /* eslint-disable no-await-in-loop */
      await closeIfRunning();
      holder.holdKeys();
      await sender.send(room, 'The key comes later');
      assert.ok(holder.held.length > 0, 'the room key was held back');
      const told = await shown('an encrypted message without its key yet', roomRecord(me, room));
      assert.match(told, /Encrypted message/);
      assert.ok(!told.includes('The key comes later'), 'shown before its key came');
      await holder.release();
      await closeIfRunning();
      await sender.send(room, 'Here is the key');
      await shown(
        'the message that brings the key',
        (record) => roomRecord(me, room)(record) && record.includes('Here is the key')
      );
      const replaced = () =>
        records().some(
          (record) =>
            roomRecord(me, room)(record) &&
            record.includes('The key comes later') &&
            record.includes('Here is the key') &&
            !/Encrypted message/.test(record)
        );
      await until('the text in place of Encrypted message', async () => replaced(), 15_000).catch(
        () => {
          console.log(`Encrypted message stayed; what the phone did:\n${pushLog()}`);
          stayed.push(room);
        }
      );
      /* eslint-enable no-await-in-loop */
    }
    assert.equal(stayed.length, 0, `Encrypted message stayed ${stayed.length} times`);
    passed(`encrypted, key later: told without its text, then with it (${sealedLater.length}x)`);
  };
  if (lateKeysOnly) {
    assert.ok(sender, 'ANDROID_TEST_SENDER sends the encrypted messages');
    await lateKeys();
    return;
  }

  // The writer blocked from mentioning the account, on another device while
  // the app is closed (the account's data, one entry per person).
  const blockedMentions = async () => {
    const blockKey = `chat.dirac.blocked_mentions.v1.${createHash('sha256')
      .update(writer.userId)
      .digest('hex')}`;
    const handled = (outcome) => async () =>
      adb('logcat', '-d').includes(`a push was handled outcome=${outcome}`);
    const mentionOf = (text) => ({
      msgtype: 'm.text',
      body: `${mine.userId} ${text}`,
      'm.mentions': { user_ids: [mine.userId] },
    });
    /** The badge of `room` in the account's list, opening its list if needed. */
    const badgeIn = async (room) => {
      shell(`am start -n ${pkg}/.MainActivity`);
      const opened = await attach();
      await until('the room in the list', async () => {
        const there = await opened.evaluate(
          (r) => !!document.querySelector(`[data-room-id="${r}"]`),
          room
        );
        if (!there) {
          await opened
            .locator(
              `[data-testid="account-group"][data-account="${me}"] [data-testid="account-home"]`
            )
            .first()
            .click({ timeout: 5_000 })
            .catch(() => undefined);
        }
        return there;
      });
      return opened;
    };
    const badgeOf = (view, room) =>
      view.evaluate((r) => {
        const row = [...document.querySelectorAll(`[data-room-id="${r}"]`)].find(
          (el) => el.getAttribute('data-highlight') === 'true'
        );
        if (!row) return { unread: false };
        const badge = row.querySelector('[data-testid="unread-badge"]');
        return {
          unread: true,
          count: badge ? Number(badge.getAttribute('data-count')) : 0,
          highlight: badge?.getAttribute('data-highlight') === 'true',
        };
      }, room);

    await closeIfRunning();
    await mine.setAccountData(blockKey, { user_id: writer.userId, blocked: true });
    await writer.sendEvent(scree, 'm.room.message', mentionOf('are you on the scree?'));
    await until('the push of the blocked mention', handled('Nothing'), DELIVERY).catch((error) => {
      console.log(`what the phone did:\n${pushLog() || '(nothing)'}`);
      throw error;
    });
    await sleep(5_000);
    assert.equal(
      records().find(saying('are you on the scree?')),
      undefined,
      "a blocked person's mention was shown"
    );
    passed('blocked mention, app closed: nothing shown');

    // Another person's mention is told as a mention.
    await closeIfRunning();
    await second.sendEvent(ridge, 'm.room.message', mentionOf('meet at the ridge'));
    const theirs = await shown("another person's mention", saying('meet at the ridge'));
    assert.match(theirs, /channel=messages_mentions/);
    passed(`blocked mention: another person's mention still told as a mention`);

    // An ordinary message in a group room is told or not as the room's level
    // says, the same for the blocked person as for anyone.
    const plainOutcome = async (who, text) => {
      await closeIfRunning();
      await who.send(ridge, text);
      // A room whose level tells nothing may not be pushed at all.
      await until(
        `the push of "${text}"`,
        async () => /a push was handled outcome=\w+/.test(adb('logcat', '-d')),
        45_000
      ).catch(() => undefined);
      await sleep(3_000);
      return !!records().find(saying(text));
    };
    const plainOther = await plainOutcome(second, 'the weather turned');
    const plainBlocked = await plainOutcome(writer, 'the wind picked up');
    assert.equal(
      plainBlocked,
      plainOther,
      'an ordinary message of the blocked person told differently'
    );
    passed(
      `blocked mention: an ordinary group message is ${
        plainOther ? 'told' : 'not told'
      }, as anyone's`
    );

    // A direct chat tells every message: theirs too, as an ordinary one.
    await closeIfRunning();
    await writer.sendEvent(direct, 'm.room.message', mentionOf('did you get my note?'));
    const ordinary = await shown(
      "the blocked person's message in a direct chat",
      saying('did you get my note?')
    );
    assert.doesNotMatch(ordinary, /channel=messages_mentions/);
    passed('blocked mention: told as an ordinary message in a direct chat');

    // Opened, the room only they mentioned the account in is unread without a red count.
    let app = await badgeIn(scree);
    await until('the room unread without a red count', async () => {
      const badge = await badgeOf(app, scree);
      return badge.unread && !badge.highlight ? badge : undefined;
    }).catch(async (error) => {
      console.log(`the badge: ${JSON.stringify(await badgeOf(app, scree))}`);
      throw error;
    });
    passed('blocked mention: the room is unread without a red count');

    // Allowed again (on another device, the app closed): a mention is told.
    await closeIfRunning();
    await mine.setAccountData(blockKey, { user_id: writer.userId, blocked: false });
    await writer.sendEvent(scree, 'm.room.message', mentionOf('still on the scree?'));
    const back = await shown('a mention once allowed again', saying('still on the scree?'));
    assert.match(back, /channel=messages_mentions/);
    app = await badgeIn(scree);
    await until('the red count again', async () => {
      const badge = await badgeOf(app, scree);
      return badge.highlight && badge.count >= 2 ? badge : undefined;
    }).catch(async (error) => {
      console.log(`the badge: ${JSON.stringify(await badgeOf(app, scree))}`);
      throw error;
    });
    passed('allowed again: the mention is told, and both count red');

    // The setting cannot be read: the small sync of the push fails and the
    // account's data never answers. The mention is told, as the last known
    // setting says, and the push is not held up waiting for it.
    await closeIfRunning();
    const stalling = await between((request) => {
      if (request.url.includes('/account_data/chat.dirac.blocked_mentions.v1.')) return 'stall';
      if (/\/sync(\?|$)/.test(request.url)) return 'fail';
      return 0;
    });
    try {
      const sent = Date.now();
      await writer.sendEvent(scree, 'm.room.message', mentionOf('anyone at the cairn?'));
      const stalledShown = await shown(
        'a mention while the setting stalls',
        saying('anyone at the cairn?')
      );
      const took = Date.now() - sent;
      assert.match(stalledShown, /channel=messages_mentions/);
      // Asked once: not again over connections renewed while it waits.
      assert.equal(stalling.counted.stalled, 1, 'the setting was not asked for once');
      assert.ok(took < 30_000, `the push waited for the setting: ${took} ms`);
      passed(
        `blocked mention: a setting that does not answer holds nothing up (${Math.round(
          took / 1000
        )} s, ${stalling.counted.stalled} stalled)`
      );
    } finally {
      stalling.close();
    }
    await Promise.all(
      [scree, ridge].map(async (room) =>
        mine.readUpTo(room, (await writer.latest(room, 1))[0].event_id)
      )
    );
    await closeIfRunning();
  };
  if (blockedMentionsOnly) {
    await blockedMentions();
    return;
  }

  // Each with the app closed, in a direct chat.
  const spoilers = async () => {
    const hidden = 'lantern';
    const mark = `<span data-mx-spoiler>${hidden}`;
    let last;
    for (const [way, html, text] of [
      ['in a line', `First ${mark}</span> way`, 'First Spoiler way'],
      ['in capitals', `Second <SPAN DATA-MX-SPOILER>${hidden}</SPAN> way`, 'Second Spoiler way'],
      [
        'over paragraphs, a rule and code',
        `<p>Third ${mark}<p>${hidden}</p><hr><pre>${hidden}</pre></span> way</p>`,
        'Third Spoiler way',
      ],
      [
        'over items of a list',
        `Fourth <ul><li>${mark}</li><li>${hidden}</span> by the pond</li></ul>`,
        'Spoiler by the pond',
      ],
      [
        'over cells of a table',
        `Fifth <table><tr><td>${mark}</td><td>${hidden}</span> by the mill</td></tr></table>`,
        'Spoiler by the mill',
      ],
      [
        'with a link, in a link',
        `Sixth <a href="https://example.org">${mark} <a href="https://example.com">${hidden}</a> ${hidden}</span></a> way`,
        'Sixth Spoiler way',
      ],
      ['in code', `<pre><code>Seventh ${mark}</span> way</code></pre>`, 'Seventh Spoiler way'],
      ['never closed', `<p>Eighth ${mark}</p><p>${hidden}</p>`, 'Eighth Spoiler'],
      ['without a format', `Ninth ${mark}</span> way`, 'Ninth Spoiler way'],
    ]) {
      /* eslint-disable no-await-in-loop */
      await closeIfRunning();
      last = await writer.sendEvent(direct, 'm.room.message', {
        msgtype: 'm.text',
        body: `${hidden} ${way}`,
        formatted_body: html,
        ...(way === 'without a format' ? {} : { format: 'org.matrix.custom.html' }),
      });
      const told = await shown(`a spoiler ${way}`, saying(text));
      assert.ok(!told.includes(hidden), `the hidden text of a spoiler ${way} was shown`);
      passed(`spoiler ${way}: reads "${text}"`);
      /* eslint-enable no-await-in-loop */
    }
    await mine.readUpTo(direct, last);
    await closeIfRunning();
  };
  if (spoilersOnly) {
    await spoilers();
    return;
  }

  // The app closed.
  await closeIfRunning();
  await writer.send(direct, 'Are you coming to the trailhead?');
  await shown('a message with the app closed', saying('Are you coming to the trailhead?'));
  passed(`closed: shown (push: ${priority()} priority)`);
  await expectDrawn('direct chat', 'Are you coming to the trailhead?', firstColor);
  if (withArtwork) {
    await expectArtwork('artwork: first account direct chat', me, direct, firstColor, firstColor);
  }

  // Swiped away from Recents.
  if (!artworkOnly) {
    shell(`am start -n ${pkg}/.MainActivity`);
    await until('the app to run', async () => pid());
    await sleep(3_000);
    const task = shell('dumpsys activity activities').match(
      new RegExp(`Task\\{\\w+ #(\\d+)[^}]*A=\\d+:${pkg.replaceAll('.', '\\.')}`)
    )?.[1];
    assert.ok(task, 'the task');
    shell(`am stack remove ${task}`);
    // Android ends the process of a removed task on some releases and keeps
    // it cached on others; either way the push must come.
    const ended = await until('the process to end', async () => !pid(), 10_000).catch(() => false);
    await until(
      'the task to go',
      async () => !shell('dumpsys activity activities').includes(`#${task} `),
      10_000
    ).catch(() => undefined);
    await writer.send(direct, 'Bring the blue tent');
    await shown('a message after a swipe from Recents', saying('Bring the blue tent'));
    passed(`swiped away: shown (process ${ended ? 'ended' : 'kept by Android'})`);

    // The device idle.
    await closeIfRunning();
    try {
      shell('dumpsys battery unplug');
      assert.match(shell('dumpsys deviceidle force-idle'), /deep idle/i);
      await writer.send(direct, 'Leaving at seven');
      await shown('a message in Doze', saying('Leaving at seven'));
      passed(`doze: shown (push: ${priority()} priority)`);
    } finally {
      shell('dumpsys deviceidle unforce');
      shell('dumpsys battery reset');
    }
  }

  // Two accounts: the second is told of its own chat, under its own tag.
  // Its sender's picture comes seconds after the message, which waits for
  // nothing and shows the picture once it is there.
  await closeIfRunning();
  const late = await latePictures(3_000);
  await writer.send(directOther, 'Did you get the map?');
  const forOther = await shown('a message for the second account', saying('Did you get the map?'));
  assert.ok(roomRecord(other, directOther)(forOther), 'told under the second account');
  passed(`two accounts: shown for each (push: ${priority()} priority)`);
  await expectDrawn('direct chat of the second account, late', 'Did you get the map?', secondColor);
  assert.ok(late.counted.late > 0, 'the picture came through the slow way');
  late.close();
  if (withArtwork) {
    await expectArtwork(
      'artwork: second account direct chat',
      other,
      directOther,
      secondColor,
      secondColor
    );
  }

  // The account reads the chat on another device as it is written: the app,
  // closed, posts nothing, not even for a moment (Android's event log names
  // every notification posted), and what it showed of the chat before goes.
  // A message left unread there is shown.
  await closeIfRunning();
  await mine.readUpTo(direct, await writer.send(direct, 'Opening this one elsewhere'));
  await until(
    'the notifications of a chat read elsewhere to go',
    async () => {
      const at = records().find(roomRecord(me, direct));
      if (at) await mine.readUpTo(direct, await writer.send(direct, 'And this one'));
      return !at;
    },
    DELIVERY
  );
  await closeIfRunning();
  adb('logcat', '-b', 'events', '-c');
  const along = ['Reading along', 'Still reading along', 'And along'];
  for (let index = 0; index < along.length; index += 1) {
    /* eslint-disable no-await-in-loop */
    const event = await writer.send(direct, along[index]);
    await sleep(index * 400);
    await mine.readUpTo(direct, event);
    /* eslint-enable no-await-in-loop */
  }
  await until(
    'the pushes of what was read elsewhere',
    async () =>
      adb('logcat', '-d').split('a push was handled outcome=Nothing').length - 1 >= along.length,
    DELIVERY
  );
  await sleep(5_000);
  const posted = () =>
    adb('logcat', '-b', 'events', '-d')
      .split('\n')
      .filter((line) => line.includes('notification_enqueue') && line.includes(`${me}|${direct}`));
  assert.deepEqual(posted(), [], 'alerted for a chat being read on another device');
  passed('read on another device as it came: nothing posted');
  await writer.send(direct, 'Where did you go?');
  await shown('a message left unread on the other device', saying('Where did you go?'));
  assert.ok(posted().length > 0, "the event log names the chat's notifications");
  passed('left unread on the other device: shown');

  // Read there after all, while another chat stays unread: the homeserver's
  // push of the changed count alone, for which Android wakes nothing and the
  // app opens nothing, takes that one chat's notification down. Continuwuity
  // sends no such push: there the phone looks for itself, a minute after the
  // last message and then two minutes after that.
  await closeIfRunning();
  await writer.send(unopened, 'Nobody opened this one');
  await shown('a chat nobody opens', saying('Nobody opened this one'));
  await closeIfRunning();
  const tellsReads = !(await fetch(`${homeserver}/_continuwuity/server_version`)).ok;
  const readAt = Date.now();
  await mine.readUpTo(direct, (await writer.latest(direct, 1))[0].event_id);
  await until(
    'the notification of the chat read elsewhere to go',
    () => !records().some(roomRecord(me, direct)),
    tellsReads ? DELIVERY : 300_000
  );
  const goneAfter = Date.now() - readAt;
  await sleep(2_000);
  assert.ok(records().some(roomRecord(me, unopened)), 'the unread chat lost its notification');
  passed(
    `read on the other device later: its notification went after ${goneAfter} ms, the unread chat's stayed (${
      tellsReads ? `push: ${priority()} priority` : 'the phone looked for itself'
    })`
  );
  await mine.readUpTo(unopened, (await writer.latest(unopened, 1))[0].event_id);

  // A mention in a group room.
  await closeIfRunning();
  await writer.sendEvent(group, 'm.room.message', {
    msgtype: 'm.text',
    body: `${mine.userId} can you lead the hike?`,
    'm.mentions': { user_ids: [mine.userId] },
  });
  const mention = await shown('a mention', saying('can you lead the hike?'));
  assert.match(mention, /channel=messages_mentions/);
  passed(`mention: shown in Mentions and keywords (push: ${priority()} priority)`);
  await expectDrawn('group room', 'can you lead the hike?', roomColor);
  let groupKey;
  if (withArtwork) {
    const colors = [
      [44, 97, 150],
      [150, 44, 150],
      [44, 150, 124],
      [150, 44, 70],
      [150, 88, 44],
      [44, 141, 150],
      [70, 44, 150],
      [44, 150, 70],
    ];
    const nightColors = [
      [140, 178, 217],
      [217, 140, 217],
      [140, 217, 198],
      [217, 140, 159],
      [217, 172, 140],
      [140, 210, 217],
      [159, 140, 217],
      [140, 217, 159],
    ];
    // Same signed 32-bit hash as the app and Java String.hashCode().
    // eslint-disable-next-line no-bitwise
    const hash = me.split('').reduce((value, char) => (31 * value + char.charCodeAt(0)) | 0, 0);
    const night = shell('am get-config').includes('-night');
    const fallback = (night ? nightColors : colors)[Math.abs(hash) % colors.length];
    groupKey = await expectArtwork(
      'artwork: group picture and sender initial',
      me,
      group,
      fallback,
      roomColor
    );
  }
  await closeIfRunning();
  await memberAvatar(group, firstAvatar);
  await writer.sendEvent(group, 'm.room.message', {
    msgtype: 'm.text',
    body: `${mine.userId} see you there`,
    'm.mentions': { user_ids: [mine.userId] },
  });
  await shown('the message after the picture changed', saying('see you there'));
  await expectDrawn('group room, opened out', 'see you there', firstColor, { expand: true });
  if (withArtwork) {
    const updated = await expectArtwork(
      'artwork: current sender picture',
      me,
      group,
      firstColor,
      roomColor
    );
    assert.equal(updated, groupKey, 'the conversation keeps its notification key');
  }
  if (artworkOnly) return;

  await blockedMentions();
  await spoilers();

  // An encrypted message the phone has no key for: told without its text.
  await closeIfRunning();
  await writer.sendEvent(sealed, 'm.room.encrypted', {
    algorithm: 'm.megolm.v1.aes-sha2',
    sender_key: 'Q2xpbWJpbmcgaXMgZnVuIGluIHRoZSBzdW1tZXI',
    session_id: 'U3VtbWl0IGF0IG5vb24gYW5kIGJhY2sgYnkgdGhyZWU',
    device_id: 'TRAILPHONE',
    ciphertext: 'QXdnQUVuQm9vdHMgYW5kIGEgd2F0ZXIgYm90dGxl',
  });
  const unreadable = await shown('an encrypted message', roomRecord(me, sealed));
  assert.match(unreadable, /Encrypted message|New message/);
  passed(`encrypted: shown without its text (push: ${priority()} priority)`);

  if (sender) {
    // Its key comes with it: shown with its text.
    await closeIfRunning();
    const readable = await sender.send(sealed, 'Meet at the north gate');
    const kind = (
      await mine.get(`/rooms/${encodeURIComponent(sealed)}/event/${encodeURIComponent(readable)}`)
    ).type;
    assert.equal(kind, 'm.room.encrypted', 'the sender encrypted');
    await shown(
      'an encrypted message the phone can read',
      (record) => roomRecord(me, sealed)(record) && record.includes('Meet at the north gate')
    );
    passed(`encrypted with its key: shown with its text (push: ${priority()} priority)`);
    await lateKeys();
  }

  // Deleted before its push arrived: nothing is shown.
  await closeIfRunning();
  adb('logcat', '-c');
  shell('svc wifi disable');
  shell('svc data disable');
  try {
    await sleep(5_000);
    const gone = await writer.send(direct, 'Ignore my last message');
    await writer.put(
      `/rooms/${encodeURIComponent(direct)}/redact/${encodeURIComponent(gone)}/trail-${Date.now()}`,
      {}
    );
  } finally {
    shell('svc wifi enable');
    shell('svc data enable');
  }
  await until(
    'the push of the deleted message',
    async () => /a push was handled outcome=Nothing/.test(adb('logcat', '-d')),
    DELIVERY
  );
  await sleep(5_000);
  assert.equal(
    records().find(saying('Ignore my last message')),
    undefined,
    'a deleted message shown'
  );
  passed('deleted before its push: nothing shown');

  // An invitation to each account, by the room's name, with the app closed.
  await [
    [mine, me, 'Summit dinner'],
    [second, other, 'Ridge cleanup'],
  ].reduce(
    (before, [who, account, name]) =>
      before.then(async () => {
        await closeIfRunning();
        const invitedTo = await writer.createRoom({ preset: 'private_chat', name });
        await writer.invite(invitedTo, who.userId);
        const invitation = await shown(
          `an invitation for ${account}`,
          (record) => record.includes(`tag=invites|${account}`) && record.includes(name)
        );
        assert.match(invitation, /channel=invitations/);
        // Withdrawn again: the Home badges count only the rooms below.
        await writer.post(`/rooms/${encodeURIComponent(invitedTo)}/kick`, { user_id: who.userId });
      }),
    Promise.resolve()
  );
  passed('invitation: shown for each account while the app is closed');

  // After a reboot, before the app is opened.
  adb('reboot');
  await sleep(10_000);
  adb('wait-for-device');
  await until('the reboot', async () => shell('getprop sys.boot_completed') === '1', 240_000);
  adb('reverse', `tcp:${reversePort}`, `tcp:${reversePort}`);
  awake();
  // The connection to the device went with the reboot.
  await phone.close().catch(() => undefined);
  phone = await until('the device after the reboot', findPhone);
  // Google Play services connect again a moment after the start.
  await sleep(20_000);
  // The system may start the app at boot (work it had scheduled); either
  // way nothing of the page runs.
  const atBoot = pid() ? 'started by the system at boot' : 'not running';
  await writer.send(direct, 'Back home safe');
  await shown('a message after a reboot', saying('Back home safe'), 180_000);
  passed(`after a reboot: shown (push: ${priority()} priority; the app ${atBoot})`);

  // A tap opens the right account at the room and the message.
  const tapped = await writer.send(directOther, 'Tap to see the photos');
  await shown('the message to tap', saying('Tap to see the photos'));
  await tapInShade('Tap to see the photos');
  page = await attach();
  await clearPrompts(page);
  await opensAt(page, directOther, tapped, 'Tap to see the photos');
  passed('tap: opened the second account at the room and the message');

  // The message on screen: the room is read. Its count goes from the list
  // and the rail, its notification and every other of the room go, and the
  // homeserver has the account's receipt, which the sender sees.
  await isRead(page, other, directOther, tapped, 'tap');

  // Opened from the launcher, not into this room: nothing of it is read.
  // The account's other chat is the last room shown, also when Android ends
  // the app right after it opened.
  await openRoom(page, elsewhereOther);
  await closeIfRunning();
  const unseen = await writer.send(directOther, 'Sent while you look elsewhere');
  await shown('a message for later', saying('Sent while you look elsewhere'));
  shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
  page = await attach();
  await clearPrompts(page);
  await elsewhere(page, directOther, 'launcher, cold', tapped);
  await staysUnread(page, other, directOther, unseen, 'launcher, cold');

  // The same with the app already open in the background: the launcher
  // brings it back where it was, and the room stays unread; a tap on the
  // room's notification reads it.
  shell('input keyevent KEYCODE_HOME');
  await sleep(2_000);
  assert.ok(pid(), 'the app runs in the background');
  const later = await writer.send(directOther, 'And one more while away');
  await shown('a message while in the background', saying('And one more while away'));
  shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
  await elsewhere(page, directOther, 'launcher, in the background', tapped);
  await staysUnread(page, other, directOther, later, 'launcher, in the background');
  shell('input keyevent KEYCODE_HOME');
  await sleep(2_000);
  await tapInShade('And one more while away');
  await opensAt(page, directOther, later, 'And one more while away');
  await isRead(page, other, directOther, later, 'tap, in the background');

  // A reply in a thread that names the user is told as any message is; one
  // that does not is quiet. A tap opens the thread at it.
  shell('input keyevent KEYCODE_HOME');
  await sleep(2_000);
  const inThread = (body, names) =>
    writer.sendEvent(directOther, 'm.room.message', {
      msgtype: 'm.text',
      body,
      ...(names ? { 'm.mentions': { user_ids: [other] } } : {}),
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: tapped,
        is_falling_back: true,
        'm.in_reply_to': { event_id: tapped },
      },
    });
  await inThread('Only among the pictures');
  const threaded = await inThread('Which picture do you like?', true);
  await shown('a mention in a thread', saying('Which picture do you like?'));
  assert.ok(!records().some(saying('Only among the pictures')), 'a quiet reply was told');
  await tapInShade('Which picture do you like?');
  await opensAt(page, directOther, threaded, 'Which picture do you like?');
  await page.getByTestId('thread-header').waitFor({ timeout: PATIENCE });
  passed('tap: opened the thread at the message');

  // A push Android delivers at a lower priority than it was sent with is
  // noted for Copy Diagnostics, one that came as it was sent is not. Only
  // the debug push receiver can bring one at will.
  const lowered = () =>
    page.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:notifier|downgraded_pushes'));
  const before = await lowered();
  const { tag } = (await pusherOf(mine)()).data;
  const count = (sentPriority) =>
    /result=-1/.test(
      shell(
        `am broadcast --include-stopped-packages -n ${pkg}/chat.dirac.DiracDebugPushReceiver ` +
          `-a chat.dirac.DEBUG_PUSH --es tag '${tag}' --ei unread 2 ` +
          `--ez high_priority false --ei sent_priority ${sentPriority}`
      )
    );
  const from = Number(shell('date +%s%3N'));
  if (count(2)) {
    assert.ok(count(1), 'the lowered push was taken');
    const after = await until('the lowered push to be noted', async () => {
      const noted = await lowered();
      return noted.count > before.count ? noted : undefined;
    });
    assert.equal(after.count, before.count + 1, 'the lowered push alone');
    assert.equal(after.times.length, before.times.length + 1);
    assert.ok(after.times.at(-1) >= from && after.times.at(-1) < from + 60_000, 'when it came');
    assert.deepEqual(Object.keys(after).sort(), ['count', 'times'], 'and nothing else');
    passed(`lowered pushes: noted for Copy Diagnostics (Android lowered ${before.count} itself)`);
  } else console.log('lowered pushes: skipped, the app has no debug push receiver');

  // Android knows the accounts' chats as conversations, which the launcher
  // lists too. Those of a room that is left, or of an account that signs
  // out, go.
  const roomsListed = (user) =>
    [
      ...new Set(
        shell('dumpsys shortcut')
          .split(`room|${user}|`)
          .slice(1)
          .map((rest) => rest.match(/^[^\s,;}]+/)?.[0])
      ),
    ].sort();
  const conversations = (user) => roomsListed(user).length > 0;
  if (Number(shell('getprop ro.build.version.sdk')) >= 30) {
    assert.ok(conversations(me) && conversations(other), "both accounts' chats are conversations");
    // One left on another device goes at once, and the others stay.
    const kept = roomsListed(other).filter((id) => id !== directOther);
    assert.ok(roomsListed(other).includes(directOther), 'the chat is a conversation');
    await second.post(`/rooms/${encodeURIComponent(directOther)}/leave`, {});
    await until(
      'the conversation of the room left to go',
      async () => !roomsListed(other).includes(directOther)
    );
    assert.deepEqual(roomsListed(other), kept, 'the conversations of the other rooms stay');
    passed('left a room: its conversation is gone from Android');
    // From the page of the room left, back to the list, where the settings are.
    await page
      .getByRole('button', { name: 'Back', exact: true })
      .first()
      .click({ timeout: PATIENCE });
    await logOut(page, { timeout: PATIENCE });
    await until("the signed-out account's conversations to go", async () => !conversations(other));
    assert.ok(conversations(me), "the other account's conversations stay");
    passed('signed out: its conversations are gone from Android');
  }
};

const run = async () => {
  // The sender and its signed identity exist before the phone signs in, as
  // a contact's do: the phone knows them by the time they write.
  const holder = senderProgram ? await keyHolder() : undefined;
  const sender = senderProgram ? await startSender(holder.url, accounts[2]) : undefined;
  try {
    await cases(holder, sender);
  } finally {
    sender?.stop();
    holder?.close();
  }
};

try {
  if (compatibility) await checkCompatibility();
  else await run();
  console.log(`android ${compatibility ? 'compatibility' : 'push'}: ok (${results.length} cases)`);
} finally {
  await Promise.all(
    [mine, second].map(async (who) => {
      const { pushers } = await who.get('/pushers').catch(() => ({ pushers: [] }));
      await Promise.all(
        pushers
          .filter((pusher) => pusher.app_id === pkg)
          .map((pusher) =>
            who
              .post('/pushers/set', { app_id: pkg, pushkey: pusher.pushkey, kind: null })
              .catch(() => undefined)
          )
      );
    })
  );
  await phone.close().catch(() => undefined);
}
