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

/** Keeps the connections of the frame of a call, for what comes in on them. */
const keepPeers = () => {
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
  /** What came out here so far: the sound's energy and packets, the picture's frames. */
  const received = async () =>
    callFrame(page).evaluate(async () => {
      const sum = { energy: 0, packets: 0, frames: 0 };
      const all = await Promise.all(
        /** @type {any} */ (window).__peers.map((peer) => peer.getStats())
      );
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
    });
  return {
    page,
    join: async () => {
      await page
        .getByTestId('room-call')
        .or(page.getByRole('button', { name: 'Join Call' }))
        .first()
        .click(PATIENCE);
      await page.locator('button[aria-label$="Microphone"]').first().waitFor(PATIENCE);
    },
    received,
    /** What comes out here in `ms`. */
    receivedIn: async (ms) => {
      const before = await received();
      await page.waitForTimeout(ms);
      const after = await received();
      return Object.fromEntries(
        Object.entries(after).map(([name, value]) => [name, value - before[name]])
      );
    },
    close: () => browser.close(),
  };
};
