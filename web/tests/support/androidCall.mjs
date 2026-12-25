// What the suites of a call in the Android app share: the app signed in, Android's own questions
// for the microphone and the camera answered as a person would, and a second person in a browser
// at whom is measured what the phone sends.

import { chromium } from 'playwright-core';
import { eventually, goOnUnverified, keepLinkPreviewsOff } from './homeserver.mjs';

const PATIENCE = { timeout: 90_000 };

export const MICROPHONE = 'android.permission.RECORD_AUDIO';
export const CAMERA = 'android.permission.CAMERA';

export const openRoom = (page, room) =>
  page.evaluate((id) => {
    window.location.hash = `#/home/${encodeURIComponent(id)}/`;
  }, room);

/**
 * Makes `homeserver` the one the app offers: the packed configuration names others. `more` is
 * what else of the configuration to replace.
 */
export const offerHomeserver = async (page, homeserver, more = {}) => {
  await page.addInitScript(
    ([address, others]) => {
      const fetchResource = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
          window.location.href
        );
        const response = await fetchResource(input, init);
        if (url.origin !== window.location.origin || url.pathname !== '/config.json')
          return response;
        const config = await response.json();
        return Response.json({
          ...config,
          ...others,
          defaultHomeserver: 0,
          homeserverList: [address],
        });
      };
    },
    [homeserver, more]
  );
  await page.reload();
};

/** Signs `account` in at `homeserver` in the app or a browser, and opens `room`. */
export const signIn = async (page, homeserver, account, room) => {
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/login/${encodeURIComponent(homeserver)}/`);
  await page.waitForFunction(
    (hs) =>
      Array.from(document.querySelectorAll('input')).some((input) => input.value === hs) &&
      !document.body.innerText.includes('Looking for the homeserver') &&
      !document.querySelector('[aria-label="Looking for the homeserver…"]'),
    homeserver,
    PATIENCE
  );
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.waitForFunction(() => !window.location.hash.startsWith('#/login'), null, PATIENCE);
  await openRoom(page, room);
};

/** The microphone and the camera a call starts with. */
export const startsWith = (page, userId, microphone, video) =>
  page.evaluate(
    ([key, value]) => window.localStorage.setItem(key, value),
    [`callPreferences${userId}`, JSON.stringify({ microphone, video, sound: true })]
  );

export const callFrame = (page) =>
  page.frames().find((frame) => frame.url().includes('/element-call/'));

/** What is on the phone's screen: the parts of `uiautomator`'s dump. */
const onScreen = async (shell) => {
  await shell('uiautomator dump /sdcard/dirac-ui.xml >/dev/null 2>&1');
  return (await shell('cat /sdcard/dirac-ui.xml')).split('<node ');
};

/** Where to tap a part of the screen. */
const middle = (node) => {
  const bounds = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node ?? '');
  if (!bounds) return undefined;
  const [left, top, right, bottom] = bounds.slice(1).map(Number);
  return `${Math.round((left + right) / 2)} ${Math.round((top + bottom) / 2)}`;
};

/** Android's question on the screen: which device it is for, and where its buttons are. */
const question = async (shell) => {
  const nodes = await onScreen(shell);
  const button = (id) => middle(nodes.find((one) => one.includes(`:id/${id}"`)));
  const message = nodes.find((one) => one.includes(':id/permission_message"'));
  if (!message) return undefined;
  return {
    device: /record audio/i.test(message) ? 'audio' : 'video',
    allow: button('permission_allow_foreground_only_button'),
    refuse: button('permission_deny_button') ?? button('permission_deny_and_dont_ask_again_button'),
  };
};

const OPEN_SETTINGS = /text="Open Settings"/i;

/**
 * Answers Android's questions with `answers` (`allow`, `refuse` or `back`, which closes it, for `audio` and `video`), one
 * for each device named, and fails when it asks for another or for one twice.
 */
export const answerAndroid = async (shell, answers) => {
  const left = new Map(Object.entries(answers));
  while (left.size > 0) {
    // eslint-disable-next-line no-await-in-loop
    const asked = await eventually(() => question(shell), { timeout: 60_000, every: 300 });
    const answer = left.get(asked.device);
    if (!answer) throw new Error(`Android asked for ${asked.device}, which nobody was to answer`);
    // eslint-disable-next-line no-await-in-loop
    await shell(answer === 'back' ? 'input keyevent KEYCODE_BACK' : `input tap ${asked[answer]}`);
    left.delete(asked.device);
    // eslint-disable-next-line no-await-in-loop
    await eventually(async () => (await question(shell))?.device !== asked.device, {
      timeout: 15_000,
      every: 300,
    });
  }
};

/** Whether Android shows one of its questions, or the app its way to Android's settings. */
export const asksNow = async (shell) =>
  (await onScreen(shell)).some(
    (node) => node.includes(':id/permission_message"') || OPEN_SETTINGS.test(node)
  );

/** Waits until the app shows its way to Android's settings, and cancels it. */
export const declineSettings = async (shell) => {
  await eventually(async () => (await onScreen(shell)).some((node) => OPEN_SETTINGS.test(node)), {
    timeout: 20_000,
    every: 300,
  });
  const cancel = (await onScreen(shell)).find((node) => /text="Cancel"/i.test(node));
  await shell(`input tap ${middle(cancel)}`);
  await eventually(async () => !(await onScreen(shell)).some((node) => OPEN_SETTINGS.test(node)), {
    timeout: 15_000,
    every: 300,
  });
};

/**
 * What the app `pkg` has Android do for a call: its foreground service, with the types it runs
 * with, and its notification, with its channel; each undefined while there is none.
 */
export const shellCall = async (shell, pkg) => {
  const [services, notifications] = await Promise.all([
    shell(`dumpsys activity services ${pkg}/chat.dirac.calls.CallService`),
    shell('dumpsys notification --noredact'),
  ]);
  // Android before 14 does not say them.
  const said = /isForeground=true[^\n]*types=0x([0-9a-f]+)/i.exec(services)?.[1];
  const types = parseInt(said ?? '0', 16);
  // The one the call's service has (`DiracNotifications.ID_CALL`).
  const record = notifications
    .split('NotificationRecord(')
    .slice(1)
    .find((one) => one.includes(`pkg=${pkg} `) && / id=7 /.test(one.split('\n')[0]));
  return {
    service: services.includes('ServiceRecord{')
      ? {
          foreground: services.includes('isForeground=true'),
          types: said && [
            // eslint-disable-next-line no-bitwise
            ...(types & 0x80 ? ['microphone'] : []),
            // eslint-disable-next-line no-bitwise
            ...(types & 0x40 ? ['camera'] : []),
          ],
        }
      : undefined,
    notification: record && {
      channel: /channel=(\S+)/.exec(record)?.[1],
      text: /android\.text=\w+ \((.*)\)/.exec(record)?.[1],
    },
  };
};

/**
 * Whether the app `pkg` records, and whether Android silences what it records, as it does to an
 * app that may not hear: undefined, 'heard' or 'silenced'.
 */
export const recording = async (shell, pkg) => {
  const uid = /uid:(\d+)/.exec(await shell(`pm list packages -U ${pkg}`))?.[1];
  // Its log of recordings, the latest last.
  const last = (await shell('dumpsys audio'))
    .split('\n')
    .filter((line) => /\brec (start|update|stop|release)\b/.test(line))
    .filter((line) => line.includes(`uid:${uid} `))
    .pop();
  if (!last || /\brec (stop|release)\b/.test(last)) return undefined;
  // Android 10 silences none it lets record, and does not say so.
  return /(?<!not )silenced/.test(last) ? 'silenced' : 'heard';
};

/**
 * Pulls the notifications down for `then`, which presses what it needs there. Through Playwright's
 * driver (`npx playwright install android`): `uiautomator dump` waits for a second in which the
 * screen stays the same, and the running time of a call never gives it one.
 */
export const inShade = async (phone, then) => {
  // What Android says in the notification of a call.
  const CALL = { text: 'Ongoing call' };
  const settled = () =>
    new Promise((resolve) => {
      setTimeout(resolve, 2_000);
    });
  // Not while it still moves, and not closed over what was just pressed.
  const tap = async (what) => {
    await phone.tap(what, { timeout: 60_000 });
    await settled();
  };
  const version = Number(await phone.shell('getprop ro.build.version.sdk'));
  const [, width] = /(\d+)x\d+\s*$/.exec((await phone.shell('wm size')).toString());
  const arrow = [31, 32].includes(version) && Math.round(Number(width) * 0.906);
  await phone.shell('cmd statusbar expand-notifications');
  await settled();
  try {
    await then({
      press: async (label) => {
        // Newer versions put the picture of Hang Up into its text, with marks for the direction
        // around the words. The driver takes no flags.
        const button = { text: new RegExp(`^(.*\\W)?${label}\\W*$`) };
        const shown = (timeout) =>
          phone.wait(button, { timeout }).then(
            () => true,
            () => false
          );
        // Below another notification, as Android's own of an unfinished setup, it shows no buttons
        // until it is pulled open, which a busy device may take for a scroll. Android 12 has its
        // arrow beside the text; elsewhere a touch there would open the call.
        let open = await shown(15_000);
        for (let tries = 0; !open && tries < 6; tries += 1) {
          // eslint-disable-next-line no-await-in-loop
          await phone.shell('cmd statusbar expand-notifications');
          // eslint-disable-next-line no-await-in-loop
          await phone.wait(CALL, { timeout: 60_000 });
          // eslint-disable-next-line no-await-in-loop
          const { x, y, height } = (await phone.info(CALL)).bounds;
          // eslint-disable-next-line no-await-in-loop
          await phone.shell(
            arrow && tries % 2 === 0
              ? `input tap ${arrow} ${y}`
              : `input swipe ${x + 5} ${y} ${x + 5} ${y + 10 * height} 400`
          );
          // eslint-disable-next-line no-await-in-loop
          await settled();
          // eslint-disable-next-line no-await-in-loop
          open = await shown(5_000);
        }
        await tap(button);
      },
      /** The call's notification itself. A tap on its first line only opens it out or folds it. */
      pressNotification: () => tap(CALL),
    });
  } finally {
    await phone.shell('cmd statusbar collapse');
  }
};

/** Keeps the connections of the frame of a call, for what comes in on them. */
export const keepPeers = () => {
  const frame = /** @type {any} */ (window);
  if (!frame.location.pathname.includes('/element-call/')) return;
  frame.__peers = [];
  const Native = frame.RTCPeerConnection;
  frame.RTCPeerConnection = class extends Native {
    constructor(...given) {
      super(...given);
      frame.__peers.push(this);
    }
  };
};

/**
 * For `addInitScript` on the phone: Element Call gets a tone in the place of the microphone's sound,
 * since an emulator's microphone hears only silence. The microphone itself is opened and stopped as
 * ever. When a track of the phone is given, switched or stopped is kept for `letGo`.
 */
export const toneForMicrophone = () => {
  const frame = /** @type {any} */ (window);
  if (!frame.location.pathname.includes('/element-call/')) return;
  frame.__switched = [];
  const note = ({ id, kind }, on) => frame.__switched.push({ at: Date.now(), id, kind, on });
  const proto = frame.MediaStreamTrack.prototype;
  const enabled = Object.getOwnPropertyDescriptor(proto, 'enabled');
  Object.defineProperty(proto, 'enabled', {
    ...enabled,
    set(on) {
      if (enabled.get.call(this) !== on) note(this, on);
      enabled.set.call(this, on);
    },
  });
  const { stop } = proto;
  proto.stop = function stopped() {
    if (this.readyState === 'live') note(this, false);
    stop.call(this);
  };
  const media = frame.navigator.mediaDevices;
  const ask = media.getUserMedia;
  media.getUserMedia = async (constraints) => {
    const stream = await ask.call(media, constraints);
    stream.getVideoTracks().forEach((camera) => {
      note(camera, true);
      camera.addEventListener('ended', () => note(camera, false));
    });
    const [microphone] = stream.getAudioTracks();
    if (!microphone) return stream;
    // Without an output of its own, which would have a part in where the phone's sound goes.
    const context = new frame.AudioContext({ sinkId: { type: 'none' } });
    context.resume();
    const oscillator = context.createOscillator();
    const out = context.createMediaStreamDestination();
    oscillator.connect(out);
    oscillator.start();
    const [tone] = out.stream.getAudioTracks();
    note(tone, true);
    // A copy goes on sounding when this one is stopped, as with a microphone.
    tone.stop = () => {
      proto.stop.call(tone);
      stop.call(microphone);
    };
    ['getSettings', 'getConstraints', 'getCapabilities', 'applyConstraints'].forEach((name) => {
      tone[name] = (...given) => microphone[name](...given);
    });
    microphone.addEventListener('ended', () => {
      tone.stop();
      tone.dispatchEvent(new Event('ended'));
    });
    stream.removeTrack(microphone);
    stream.addTrack(tone);
    return stream;
  };
};

/**
 * When the microphone and the camera of the call in `page`, which began with `toneForMicrophone`,
 * were both off, by the phone's clock: 0 if they never were on, `Infinity` while one is on.
 */
export const letGo = async (page) => {
  const all = (await callFrame(page)?.evaluate(() => /** @type {any} */ (window).__switched)) ?? [];
  const last = new Map();
  all.forEach((one) => {
    if (last.get(one.id)?.on !== one.on) last.set(one.id, one);
  });
  const each = [...last.values()];
  return each.some(({ on }) => on) ? Infinity : Math.max(0, ...each.map(({ at }) => at));
};

/**
 * When Android noted that a phone call has the sound, oldest first, by the phone's clock. It notes
 * the time of day in the phone's own time zone.
 */
export const phoneCallsNoted = async (shell) => {
  const [now, zone] = (await shell("date '+%s %z'")).trim().split(' ');
  const [, sign, hours, minutes] = /([+-])(\d\d)(\d\d)/.exec(zone);
  const ahead = Number(`${sign}1`) * (Number(hours) * 60 + Number(minutes)) * 60_000;
  const day = 24 * 3_600_000;
  const midnight = Math.floor((Number(now) * 1_000 + ahead) / day) * day - ahead;
  return [
    ...(await shell('dumpsys audio')).matchAll(
      /(\d\d):(\d\d):(\d\d)[:.](\d{3}) setMode\(MODE_IN_CALL/g
    ),
  ].map(
    ([, h, m, s, ms]) =>
      midnight + ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1_000 + Number(ms)
  );
};

/** What came out so far in the call of `page`, which began with `keepPeers`: the sound's energy and packets, the picture's frames. */
export const received = async (page) =>
  (await callFrame(page)?.evaluate(async () => {
    const frame = /** @type {any} */ (window);
    const sum = { energy: 0, packets: 0, frames: 0 };
    const all = await Promise.all((frame.__peers ?? []).map((peer) => peer.getStats()));
    all.forEach((stats) =>
      stats.forEach((entry) => {
        if (entry.type !== 'inbound-rtp') return;
        if (entry.kind === 'audio') {
          sum.energy += entry.totalAudioEnergy ?? 0;
          sum.packets += entry.packetsReceived ?? 0;
        } else sum.frames += entry.framesDecoded ?? 0;
      })
    );
    return sum;
  })) ?? { energy: 0, packets: 0, frames: 0 };

/**
 * The second person: `account` in a headless browser with the web client at `webUrl`, in the call
 * of `room`, sending its own tone and picture.
 */
export const secondPerson = async ({ webUrl, homeserver, account, userId, room }) => {
  const browser = await chromium.launch({
    headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] });
  await context.route(
    (url) => url.pathname === '/config.json',
    (route) =>
      route.fulfill({
        json: {
          defaultHomeserver: 0,
          homeserverList: [homeserver],
          allowCustomHomeservers: false,
          hashRouter: { enabled: true, basename: '/' },
        },
      })
  );
  await context.addInitScript(
    ([key, value]) => window.localStorage.setItem(key, value),
    [`callPreferences${userId}`, JSON.stringify({ microphone: true, video: true, sound: true })]
  );
  await context.addInitScript(keepPeers);
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  await goOnUnverified(page);
  await page.goto(`${webUrl}/`);
  await signIn(page, homeserver, account, room);
  return {
    page,
    /** Joins the call of the open room, or of `at`. */
    join: async (at) => {
      if (at) await openRoom(page, at);
      await page
        .getByTestId('room-call')
        .or(page.getByRole('button', { name: 'Join Call' }))
        .first()
        .click(PATIENCE);
      await page.locator('button[aria-label$="Microphone"]').first().waitFor(PATIENCE);
    },
    /** Leaves the call, if it is in one. */
    leave: async () => {
      if (!callFrame(page)) return;
      await page.getByRole('button', { name: 'End', exact: true }).first().click(PATIENCE);
      await page.locator('iframe[title="Call Embed"]').waitFor({ state: 'detached', ...PATIENCE });
    },
    /** What comes out here in `ms`. */
    receivedIn: async (ms) => {
      const before = await received(page);
      await page.waitForTimeout(ms);
      const after = await received(page);
      return Object.fromEntries(
        Object.entries(after).map(([name, value]) => [name, value - before[name]])
      );
    },
    /** Follows from now on what arrives here; its answer says when a sound and a picture last did. */
    follow: async () => {
      const frame = callFrame(page);
      await frame.evaluate(() => {
        const own = /** @type {any} */ (window);
        own.clearInterval(own.__following);
        own.__picture = 0;
        own.__sizes = [];
        let before;
        let busy = false;
        own.__following = own.setInterval(async () => {
          if (busy) return;
          busy = true;
          const at = Date.now();
          const now = { packets: 0, bytes: 0, picture: 0 };
          const all = await Promise.all((own.__peers ?? []).map((peer) => peer.getStats()));
          all.forEach((stats) =>
            stats.forEach((entry) => {
              if (entry.type !== 'inbound-rtp') return;
              if (entry.kind === 'audio') {
                now.packets += entry.packetsReceived ?? 0;
                now.bytes += entry.bytesReceived ?? 0;
              } else now.picture += entry.framesDecoded ?? 0;
            })
          );
          // How large its packets are says what is in them; the sound itself comes out later.
          const size = before && (now.bytes - before.bytes) / (now.packets - before.packets);
          if (size) own.__sizes.push({ at, size });
          if (before && now.picture > before.picture) own.__picture = at;
          before = now;
          busy = false;
        }, 50);
      });
      return async () => {
        const { sizes, picture } = await frame.evaluate(() => {
          const own = /** @type {any} */ (window);
          return { sizes: own.__sizes, picture: own.__picture };
        });
        // Encrypted silence has about 80 bytes here, the tone 115.
        const sound = sizes.findLast(({ size }) => size > 90)?.at ?? 0;
        return { sound, picture };
      };
    },
    close: () => browser.close(),
  };
};
