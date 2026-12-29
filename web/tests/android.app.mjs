// Drives the Android app, with the backend running natively in it, against a
// real homeserver: the UI loaded from Tauri's own origin, login, the room
// list, a room's history, receiving and sending, a picture and a video served
// by the backend's `dirac-media` scheme, a range request, sound larger than
// one range answer played through and seeked, a picture and a text shared
// from another app, a file that reaches the backend in parts, and an empty
// file.
//
// It needs the app installed and started on a device or emulator that adb
// sees, with WebView debugging on (a test build, `chat.dirac.dev`, has it; the
// app users install, `chat.dirac`, does not),
// the homeserver reachable from the device at the address the suite is given
// (`adb reverse` for a local one), and fresh app data. See the README.
//
// With DIRAC_TEST_RTC_FOCUS, the address of a JWT service on this machine,
// it also starts a call: it signs in through a proxy that offers that
// service as the homeserver's call transport, and gives the device the
// proxy's, the service's and LiveKit's ports (CALL_TEST_LIVEKIT_PORTS,
// default 17880,17881: LiveKit's signaling and its media over TCP) with
// `adb reverse`. The second account then joins from the web client at
// CALL_TEST_WEB_URL in a headless Chromium, and must hear the phone.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _android as android, chromium } from 'playwright-core';
import { pictureDrawn, readScreen } from './support/drawnNotification.mjs';
import { allowCalls, device, eventually, png } from './support/homeserver.mjs';
import { startRtcProxy } from './support/rtcProxy.mjs';
import { checkFrame, probeFrame, startOldService } from './support/legacyFrame.mjs';
import { scrubber } from './support/scrub.mjs';
import { HIDE_SECRETS, captureFailure, sameSecret, secretMatches } from './support/secrets.mjs';
import { within } from './support/bounded.mjs';
import { backsAsked, systemBack } from './support/systemBack.mjs';
import { installRawLink } from './support/rawLink.mjs';
import { checkAndroidStarts } from './support/androidStart.mjs';
import {
  androidDevices,
  authorityOutcome,
  authorityScript,
  leftByRun,
} from './support/androidDevice.mjs';
import {
  checkAndroidPushWake,
  checkAndroidPushWithoutNotifier,
} from './support/androidPushWake.mjs';
import { checkListedAsHere, readMemberSections } from './support/memberSections.mjs';
import { exportKeys, openSettings, settingRow } from './support/openSettings.mjs';

/** How long each step of a failure's diagnostics may take. */
const DIAGNOSTIC_WAIT = 15_000;

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
// Where the UI loads from: Tauri's own origin, or the dev server's page in a
// debug build (`http://localhost:9080`).
const origin = process.env.ANDROID_TEST_ORIGIN ?? 'http://tauri.localhost';
const shots = process.env.ANDROID_TEST_SCREENSHOTS;
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
// Run just the sign-in and call permission checks with the JWT fixture.
const callPermissionsOnly = process.env.ANDROID_TEST_CALL_PERMISSIONS_ONLY === '1';
if (callPermissionsOnly && !focus)
  throw new Error('The call permission checks require a JWT service');
const pushGateway = process.env.DIRAC_TEST_PUSH_URL;
const pushCapture = process.env.DIRAC_TEST_PUSH_CAPTURE;
const pushWake = process.env.ANDROID_TEST_PUSH_WAKE === '1';
const pushWithoutNotifier = process.env.ANDROID_TEST_PUSH_NO_NOTIFIER === '1';
// Sign in, then only the closed-app push steps (with ANDROID_TEST_PUSH_WAKE,
// the wake queue's): the rest of the suite is left out.
const pushOnly = process.env.ANDROID_TEST_PUSH_ONLY === '1';
// Sign in, then only the videos of link previews (checkPreviewVideos).
const previewVideosOnly = process.env.ANDROID_TEST_PREVIEW_VIDEOS_ONLY === '1';
// ANDROID_TEST_PART runs one part of the suite, on a device and with accounts of
// its own, so that the parts of one server run at once on several emulators:
// 'starts' (the app's starts in each theme), 'navfiles' (Back, background
// sync, search, insets, files, shares, and the refused share on a cold
// start), 'presence' (presence and the member list), 'mediarest'
// (notifications, media, uploads and saving, recovery, settings, calls, Add
// Account) and 'videos' (the preview videos). Unset: the whole suite in one
// run, as before.
const part = process.env.ANDROID_TEST_PART ?? '';
if (part && !['starts', 'navfiles', 'presence', 'mediarest', 'videos'].includes(part)) {
  throw new Error(`ANDROID_TEST_PART: no part ${part}`);
}
/** @param {string} name */
const doing = (name) => !part || part === name;
if ((pushWake || pushWithoutNotifier || pushOnly) && !pushGateway) {
  throw new Error('The Android push wake tests require the gateway and capture URLs');
}
if (Boolean(pushGateway) !== Boolean(pushCapture)) {
  throw new Error(
    'Set both DIRAC_TEST_PUSH_URL and DIRAC_TEST_PUSH_CAPTURE for the Android push step'
  );
}
// Failure output names no homeserver, call transport, account, room or token.
const { scrub, learn } = scrubber(homeserver);
if (focus) learn(focus);
if (pushGateway) learn(pushGateway);
if (pushCapture) learn(pushCapture);
const proxy = await startRtcProxy({
  homeserver,
  focus,
  port: Number(process.env.CALL_TEST_PROXY_PORT ?? 0),
});
// The address the app signs in to.
const appHomeserver = `http://127.0.0.1:${proxy.port}`;
const MEMBER = 'org.matrix.msc3401.call.member';
const PATIENCE = { timeout: 90_000 };

/** A one-second test pattern as WebM, when ffmpeg is there to make it. */
const clip = (() => {
  const path = join(mkdtempSync(join(tmpdir(), 'dirac-android-')), 'clip.webm');
  try {
    execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=1:size=64x64:rate=10',
      '-c:v',
      'libvpx',
      '-y',
      path,
    ]);
    return readFileSync(path);
  } catch {
    return undefined;
  }
})();

/**
 * A minute of noise as WAV, about 11 MB: more than two answers to a range
 * request carry (4 MiB each). Sound, because the emulator itself crashes
 * now and then while its WebView decodes video.
 */
const longSound = (() => {
  const path = join(mkdtempSync(join(tmpdir(), 'dirac-android-')), 'noise.wav');
  try {
    execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'anoisesrc=d=60:c=pink:r=48000',
      '-ac',
      '2',
      '-c:a',
      'pcm_s16le',
      '-y',
      path,
    ]);
    return readFileSync(path);
  } catch {
    return undefined;
  }
})();

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
const talk = await me.createRoom({ name: 'Talk', preset: 'public_chat' });
// As Dirac makes rooms: every member may join a call.
await allowCalls(me, talk);
await friend.join(talk);
await friend.send(talk, 'morning from the other side');

// The device ANDROID_SERIAL names, as adb does; otherwise the first one.
// With two emulators running, the first one adb lists is not always the
// one meant.
const serial = process.env.ANDROID_SERIAL;

/** Runs adb for the device under test. */
const adb = (...args) =>
  execFileSync('adb', [...(serial ? ['-s', serial] : []), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // The system log runs to many megabytes.
    maxBuffer: 256 * 1024 * 1024,
  }).toString();

// The https step (README): the backend reaches a homeserver over TLS at two
// addresses, one whose certificate a test certificate authority signed and
// one self-signed. The authority goes into the device's user store, as a
// person would add their own in Settings, which needs adb as root (an
// emulator with Google APIs). adb goes back to an ordinary shell straight
// after, because a share sent from a root shell does not pass its read grant
// on. The app keeps the trust it read for as long as it runs, so it is
// started again once the authority is there.
const [trustedTls, untrustedTls] = (process.env.ANDROID_TEST_TLS ?? '')
  .split(/\s+/)
  .filter(Boolean);
const tlsAuthority = process.env.ANDROID_TEST_TLS_CA;
const tlsStep = Boolean(trustedTls && untrustedTls && tlsAuthority);
const userAuthorities = '/data/misc/user/0/cacerts-added';
const userAuthority =
  tlsStep &&
  `${userAuthorities}/${execFileSync('openssl', [
    'x509',
    '-subject_hash_old',
    '-noout',
    '-in',
    tlsAuthority,
  ])
    .toString()
    .trim()}.0`;
// Runs `commands` in a root shell, then returns adb to an ordinary one, and
// returns what they printed. adbd restarts both times and forgets reversed
// ports, so they are put back.
const asRoot = async (commands) => {
  const reversed = adb('reverse', '--list')
    .split('\n')
    .map((line) => line.trim().split(/\s+/).slice(-2))
    .filter((pair) => pair.length === 2 && pair.every((end) => end.startsWith('tcp:')));
  const restartAdbd = async (command, root) => {
    // adb can report an error for a restart that happened (the connection
    // closes under it): what counts is the shell it comes back with.
    try {
      adb(command);
    } catch {
      // Checked below.
    }
    await eventually(
      async () => {
        try {
          return (adb('shell', 'id', '-u').trim() === '0') === root;
        } catch {
          return false;
        }
      },
      { timeout: 30_000 }
    );
  };
  try {
    await restartAdbd('root', true);
    return adb('shell', commands);
  } finally {
    // Always an ordinary shell after, even if a run before left it root: the
    // emulators are shared.
    await restartAdbd('unroot', false);
    reversed.forEach(([onDevice, host]) => adb('reverse', onDevice, host));
  }
};
// The test authority is taken off the device however the run ends, from
// the moment this run put it there. The suite's own, found there already
// (a run killed outright cannot take it away), is used as it is and left;
// another one under the same name is never replaced (the run stops).
let authorityPlaced = false;
const removeAuthority = async () => {
  if (!authorityPlaced) return;
  await asRoot(`rm -f ${userAuthority}`);
  authorityPlaced = false;
};
// What shared storage held when the run started: what the run saved or put
// there is taken away when it ends, and nothing else (the emulators are
// shared, and the saved files filled their data partitions).
const listShared = () =>
  adb('shell', 'find /sdcard/ -type f 2>/dev/null; true')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
const sharedBefore = listShared();
const removeSaved = () => {
  const left = leftByRun(sharedBefore, listShared());
  left.forEach((path) => adb('shell', 'rm', '-f', `'${path.replaceAll("'", "'\\''")}'`));
  if (left.length > 0) console.log(`removed what the run saved: ${left.length} files`);
};
// Everything the run leaves goes, once, however it ends: at its end, on a
// failure, and when it is stopped (`timeout` sends SIGTERM; only SIGKILL
// cannot be answered, which the reuse of the suite's own authority covers).
let cleaned = false;
let stopLinkedPicture = () => {};
let stopPreviewVideos = () => {};
const cleanDevice = async () => {
  if (cleaned) return;
  cleaned = true;
  stopLinkedPicture();
  stopPreviewVideos();
  try {
    removeSaved();
  } catch (error) {
    console.error(`what the run saved may still be on the device: ${error.message}`);
  }
  await removeAuthority().catch((error) => {
    console.error(`the test authority is still on the device: ${error.message}`);
  });
};
['SIGTERM', 'SIGINT', 'SIGHUP'].forEach((signal) => {
  process.once(signal, () => {
    console.error(`stopped by ${signal}: taking away what the run left on the device`);
    cleanDevice().finally(() => process.exit(1));
  });
});
// The first frames of a start in each theme (support/androidStart.mjs). The
// app goes on running with no theme chosen and the system's light.
if (!callPermissionsOnly && !previewVideosOnly && doing('starts')) {
  await checkAndroidStarts({ adb, android, serial, pkg, shots });
}
const { phone, page } = await (async () => {
  try {
    if (tlsStep) {
      [homeserver, trustedTls, untrustedTls].forEach((address) => {
        const { port } = new URL(address);
        if (port) adb('reverse', `tcp:${port}`, `tcp:${port}`);
      });
      const pushed = '/data/local/tmp/dirac-test-ca.pem';
      adb('push', tlsAuthority, pushed);
      const placing = await asRoot(
        authorityScript({
          pushed,
          target: userAuthority,
          prepare: `mkdir -p ${userAuthorities} && chown system:system ${userAuthorities} && chmod 755 ${userAuthorities}`,
          seal: (file) => `chown system:system '${file}' && chmod 644 '${file}'`,
          settle: `restorecon -R ${userAuthorities}`,
        })
      );
      authorityPlaced = authorityOutcome(placing, { target: userAuthority, serial }).installed;
      adb('shell', 'am', 'force-stop', pkg);
      adb('shell', 'am', 'start', '-n', `${pkg}/.MainActivity`);
    }
    const phones = await androidDevices(android);
    const found = serial ? phones.find((one) => one.serial() === serial) : phones[0];
    if (!found) throw new Error(serial ? `no Android device ${serial}` : 'no Android device');
    const webview = await found.webView({ pkg });
    return { phone: found, page: await webview.page() };
  } catch (error) {
    await cleanDevice();
    throw error;
  }
})();
// The app signs in through the proxy, and calls reach the JWT service and
// LiveKit's signaling and media over TCP (LiveKit announces 127.0.0.1).
execFileSync('adb', ['-s', phone.serial(), 'reverse', `tcp:${proxy.port}`, `tcp:${proxy.port}`]);
if (focus) {
  const livekit = (process.env.CALL_TEST_LIVEKIT_PORTS ?? '17880,17881').split(',');
  [new URL(focus).port, ...livekit].forEach((port) => {
    execFileSync('adb', ['-s', phone.serial(), 'reverse', `tcp:${port}`, `tcp:${port}`]);
  });
}
// What the page says about shares, for when one does not arrive.
const shareConsole = [];
page.on('console', (message) => {
  if (/sharetarget|share/i.test(message.text()) || message.type() === 'error') {
    shareConsole.push(`${message.type()}: ${message.text()}`);
  }
});
page.on('pageerror', (error) => shareConsole.push(`pageerror: ${error.message}`));
// Presses a system UI button by its label through adb alone, as a person
// would: the system pickers are outside the webview. A slow emulator may
// cover the picker with a "System UI isn't responding" dialog; that one is
// answered with "Wait" and the search goes on.
const pressSystemButton = async (label, { timeout, press = true }) => {
  const deadline = Date.now() + timeout;
  const tapNode = async (node) => {
    const bounds = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
    if (!bounds) return false;
    const [x1, y1, x2, y2] = bounds.slice(1).map(Number);
    const at = [(x1 + x2) / 2, (y1 + y2) / 2].map(Math.round);
    const since = (await phone.shell("date '+%m-%d %H:%M:%S.000'")).toString().trim();
    await phone.shell(`input tap ${at.join(' ')}`);
    // A tap while the window is still coming in meets nothing; Android's log says so.
    const log = await phone.shell(`logcat -d -T '${since}' -s InputDispatcher`);
    return !log.toString().includes(`No new touched window at (${at[0]}.0, ${at[1]}.0)`);
  };
  // A dump can hang for good (uiautomator waits for the screen to settle):
  // each adb call gets what is left of the time, and fails the step after.
  const bounded = (command) => {
    let timer;
    return Promise.race([
      phone.shell(command),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${command} did not finish; no ${label} button found`)),
          Math.max(deadline - Date.now(), 5000)
        );
      }),
    ]).finally(() => clearTimeout(timer));
  };
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    await bounded('uiautomator dump /sdcard/dirac-ui.xml');
    // eslint-disable-next-line no-await-in-loop
    const nodes = (await bounded('cat /sdcard/dirac-ui.xml')).toString().split('<node ');
    const wait = nodes.find((n) => n.includes('resource-id="android:id/aerr_wait"'));
    const node = nodes.find(
      (n) => label.test(/ text="([^"]*)"/.exec(n)?.[1] ?? '') && / clickable="true"/.test(n)
    );
    // eslint-disable-next-line no-await-in-loop
    if (wait) await tapNode(wait);
    else if (node && !press) return;
    // eslint-disable-next-line no-await-in-loop
    else if (node && (await tapNode(node))) return;
    if (Date.now() > deadline) {
      // What was in front instead: the picker that never came, or one that
      // came with other labels.
      // eslint-disable-next-line no-await-in-loop
      const inFront = await phone
        .shell('dumpsys window | grep -m 2 -E "mCurrentFocus|mFocusedApp"')
        .then((out) => out.toString().trim().replace(/\s+/g, ' '))
        .catch(() => 'unknown');
      const shown = nodes
        .filter((n) => / clickable="true"/.test(n))
        .map((n) => / text="([^"]*)"/.exec(n)?.[1] || / content-desc="([^"]*)"/.exec(n)?.[1])
        .filter(Boolean);
      throw new Error(
        `no ${label} button on screen; in front: ${inFront}; clickable: ${JSON.stringify(shown)}`
      );
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 1000);
    });
  }
};

const callMemberships = async (who) =>
  (await me.get(`/rooms/${encodeURIComponent(talk)}/state`)).filter(
    (event) =>
      event.type === MEMBER &&
      event.state_key.includes(who.userId) &&
      Object.keys(event.content ?? {}).length > 0
  ).length;

/** A permission activity must own the visible window within two seconds of the tap. */
const startCallWithPermissionPrompt = async (callButton, media) => {
  await callButton.click({ trial: true, ...PATIENCE });
  const started = performance.now();
  await callButton.click({ timeout: 2_000 });
  const shown = await eventually(
    async () => {
      const windows = (await phone.shell('dumpsys window')).toString();
      const id = /mCurrentFocus=Window\{(\w+)[^\n]*GrantPermissionsActivity/.exec(windows)?.[1];
      if (!id) return undefined;
      const window = windows
        .split(/\n\s*Window #\d+/)
        .find((entry) => entry.includes(`Window{${id} `) && entry.includes('mHasSurface=true'));
      return window ? performance.now() - started : undefined;
    },
    { timeout: Math.max(0, 2_000 - (performance.now() - started)), every: 50 }
  );
  assert.ok(shown <= 2_000, `${media} permission prompt took ${Math.round(shown)} ms`);
  console.log(`call permission: ${media} dialog showed in ${Math.round(shown)} ms`);
};

/**
 * Starts a call after a fresh runtime permission state, and leaves it open. What Android refuses
 * is `android.call-devices.mjs`'s.
 */
const checkCallPermissions = async (callButton) => {
  const microphone = 'android.permission.RECORD_AUDIO';
  await phone.shell(`pm revoke ${pkg} ${microphone}`);
  await phone.shell(`pm clear-permission-flags ${pkg} ${microphone} user-set user-fixed`);

  await startCallWithPermissionPrompt(callButton, 'microphone');
  await pressSystemButton(/^While using the app$/i, PATIENCE);
  const state = (await phone.shell(`dumpsys package ${pkg}`)).toString();
  assert.match(state, /android\.permission\.RECORD_AUDIO: granted=true/, 'the microphone');
  await eventually(async () => (await callMemberships(me)) === 1, PATIENCE);
  console.log('call permission: granting connects the call');
};

const endPermissionTestCall = async () => {
  await page.getByRole('button', { name: 'End', exact: true }).first().click(PATIENCE);
  await eventually(async () => (await callMemberships(me)) === 0, PATIENCE);
  await page.locator('iframe[title="Call Embed"]').waitFor({ state: 'detached', ...PATIENCE });
};

const checkVideoCallPermission = async () => {
  const camera = 'android.permission.CAMERA';
  await phone.shell(`pm revoke ${pkg} ${camera}`);
  await phone.shell(`pm clear-permission-flags ${pkg} ${camera} user-set user-fixed`);
  await page.evaluate((user) => {
    localStorage.setItem(
      `callPreferences${user}`,
      JSON.stringify({ microphone: true, video: true, sound: true })
    );
  }, me.userId);
  await page.reload(PATIENCE);
  await startCallWithPermissionPrompt(page.getByTestId('room-call'), 'camera');
  await pressSystemButton(/^While using the app$/i, PATIENCE);
  const state = (await phone.shell(`dumpsys package ${pkg}`)).toString();
  assert.match(state, /android\.permission\.CAMERA: granted=true/, 'the camera');
  await eventually(async () => (await callMemberships(me)) === 1, PATIENCE);
  await endPermissionTestCall();
  console.log('call permission: granting the camera connects the video call');
};
const shot = async (name) => {
  if (shots) writeFileSync(join(shots, `${name}.png`), await page.screenshot());
};
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Clicks the Download button of the latest message that shows `name`. */
const clickDownload = async (name) => {
  const item = page.locator('[data-testid="timeline"] [data-item-id]', { hasText: name }).last();
  await item.locator('button', { hasText: /^Download \(/ }).click(PATIENCE);
};
/** Waits for the download bar to say `text`. */
const downloadSays = (text, options = PATIENCE) => page.getByText(text).first().waitFor(options);

/**
 * An eight-second H.264 clip as X serves its videos (MP4; with AAC sound
 * unless it stands for a GIF), made with ffmpeg.
 */
const xClip = (width, height, sound) => {
  const path = join(mkdtempSync(join(tmpdir(), 'dirac-android-')), 'clip.mp4');
  execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    `testsrc2=duration=8:size=${width}x${height}:rate=24`,
    ...(sound ? ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=8'] : []),
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-profile:v',
    'main',
    ...(sound ? ['-c:a', 'aac', '-shortest'] : []),
    '-movflags',
    '+faststart',
    '-y',
    path,
  ]);
  return readFileSync(path);
};

/**
 * A still image in a video's shape, as fxTwitter names one for a post's
 * video: nearly white (a pale sky over a pale field), dark (a dim band of
 * sky over a night field) or colorful (color bars), so that the play button
 * is seen on each.
 */
const xStill = (width, height, kind) => {
  const path = join(mkdtempSync(join(tmpdir(), 'dirac-android-')), 'still.jpg');
  const scene = ([ground, sky, field]) => [
    `color=c=${ground}:size=${width}x${height}`,
    [
      `drawbox=x=0:y=0:w=iw:h=ih*0.35:color=${sky}:t=fill`,
      `drawbox=x=0:y=ih*0.6:w=iw:h=ih*0.4:color=${field}:t=fill`,
    ].join(','),
  ];
  const [source, filter] = {
    white: scene(['0xfbfbf8', '0xf1f4f7', '0xeef0ea']),
    dark: scene(['0x0e1118', '0x5a6b8c', '0x232b3a']),
    color: [`smptehdbars=size=${width}x${height}`, 'null'],
  }[kind];
  execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    source,
    '-vf',
    filter,
    '-frames:v',
    '1',
    '-y',
    path,
  ]);
  return readFileSync(path);
};

/**
 * What the player of a link preview's video shows, read inside its frame:
 * the frame's page and the video's box in it, and how far the video is.
 */
const playerState = async (player) => {
  const frame = await (await player.elementHandle(PATIENCE))?.contentFrame();
  assert.ok(frame, 'the player has no frame');
  return frame.evaluate(() => {
    const video = document.querySelector('video');
    const box = video?.getBoundingClientRect();
    const scroller = document.scrollingElement;
    return {
      background: getComputedStyle(document.body).backgroundColor,
      view: [window.innerWidth, window.innerHeight],
      box: box && [box.left, box.top, box.right, box.bottom].map((n) => Math.round(n)),
      scrolled: scroller ? [scroller.scrollLeft, scroller.scrollTop] : [0, 0],
      wide: scroller ? scroller.scrollWidth > scroller.clientWidth : false,
      poster: video?.getAttribute('poster') ?? null,
      // What lies in the player beside its video, over its controls.
      over: Array.from(document.body.children)
        .filter((child) => child !== video && child.localName !== 'script')
        .map((child) => child.localName),
      readyState: video?.readyState,
      networkState: video?.networkState,
      error: video?.error?.code ?? null,
      paused: video?.paused,
      currentTime: video?.currentTime,
      size: video ? [video.videoWidth, video.videoHeight] : null,
      fullscreen: document.fullscreenElement === video,
      fullscreenEnabled: document.fullscreenEnabled,
    };
  });
};

/** Waits until `check` holds for the player's state, which a failure shows. */
const untilPlayer = async (player, what, check, timeout = 30_000) => {
  const deadline = Date.now() + timeout;
  let state;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    state = await playerState(player);
    if (check(state)) return state;
    if (Date.now() > deadline) break;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
  }
  return assert.fail(`${what}: ${JSON.stringify(state)}`);
};

/**
 * The videos of X link previews play in the app (reported: on Android the
 * player's frame stayed white, its controls out of sight, and nothing
 * played). A portrait and a landscape video, a GIF and the video of a quoted
 * post, on X's own hosts as the suite answers them, with fxTwitter's answers
 * given to the page's fetch. Each player's page is black, with the video's box filling it
 * inside its frame, which lies inside the screen and does not scroll; a tap
 * plays a video (its time advances), a GIF plays by itself, and a video
 * plays on in full screen. The players are srcdoc frames, which inherit the
 * app's CSP: Tauri once added a style-src to it that refused their style.
 * Before it plays, each shows the still image fxTwitter names for it
 * (nearly white, dark or colorful) under the video's own controls, with
 * nothing over them, in the place its video then takes (Android's WebView
 * draws no first frame: without it the player is black).
 */
const checkPreviewVideos = async () => {
  // The same policy refused the <style> elements libraries add to the page
  // (vaul's drawers among them): a refused one has no style sheet.
  const refused = await page.evaluate(() =>
    Array.from(document.querySelectorAll('style'))
      .filter((style) => !style.sheet)
      .map((style) => (style.textContent ?? '').slice(0, 80))
  );
  const media = new Map([
    ['/portrait.mp4', xClip(288, 512, true)],
    ['/landscape.mp4', xClip(512, 288, true)],
    ['/gif.mp4', xClip(320, 320, false)],
  ]);
  const stills = new Map();
  ['white', 'dark', 'color'].forEach((kind) => {
    stills.set(`/portrait-${kind}.jpg`, xStill(288, 512, kind));
    stills.set(`/landscape-${kind}.jpg`, xStill(512, 288, kind));
  });
  stills.set('/gif-dark.jpg', xStill(320, 320, 'dark'));
  const stillsAsked = [];
  // On X's own hosts, as fxTwitter names a post's media: a video elsewhere
  // waits for a press before anything asks its site (UrlPreviewCard). The
  // page's routes answer them, in every frame of the page.
  const videoBase = 'https://video.twimg.com/dirac-fixture';
  const base = 'https://pbs.twimg.com/dirac-fixture';
  const hosts = /^https:\/\/(video|pbs)\.twimg\.com\/dirac-fixture\//;
  const serve = async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^\/dirac-fixture/, '');
    const still = stills.get(path);
    if (request.method() === 'GET' && still) {
      stillsAsked.push(path);
      await route.fulfill({ status: 200, contentType: 'image/jpeg', body: still });
      return;
    }
    const body = media.get(path);
    if (request.method() !== 'GET' || !body) {
      await route.fulfill({ status: 404, body: '' });
      return;
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec((await request.allHeaders()).range ?? '');
    if (!range) {
      await route.fulfill({
        status: 200,
        contentType: 'video/mp4',
        headers: { 'Accept-Ranges': 'bytes' },
        body,
      });
      return;
    }
    const start = Number(range[1]);
    const end = Math.min(range[2] ? Number(range[2]) : body.length - 1, body.length - 1);
    await route.fulfill({
      status: 206,
      contentType: 'video/mp4',
      headers: {
        'Content-Range': `bytes ${start}-${end}/${body.length}`,
        'Accept-Ranges': 'bytes',
      },
      body: body.subarray(start, end + 1),
    });
  };
  await page.route(hosts, serve);
  stopPreviewVideos = () => {
    stopPreviewVideos = () => {};
    page.unroute(hosts, serve).catch(() => {});
  };
  const video = (path, [width, height], still, type = 'video') => ({
    url: `${videoBase}${path}`,
    format: 'video/mp4',
    type,
    width,
    height,
    thumbnail_url: `${base}${still}`,
  });
  const posts = {
    991230061: {
      text: 'portrait-video',
      media: { videos: [video('/portrait.mp4', [288, 512], '/portrait-white.jpg')] },
    },
    991230065: {
      text: 'portrait-dark',
      media: { videos: [video('/portrait.mp4', [288, 512], '/portrait-dark.jpg')] },
    },
    991230066: {
      text: 'portrait-color',
      media: { videos: [video('/portrait.mp4', [288, 512], '/portrait-color.jpg')] },
    },
    991230067: {
      text: 'landscape-white',
      media: { videos: [video('/landscape.mp4', [512, 288], '/landscape-white.jpg')] },
    },
    991230068: {
      text: 'landscape-color',
      media: { videos: [video('/landscape.mp4', [512, 288], '/landscape-color.jpg')] },
    },
    991230062: {
      text: 'landscape-video',
      media: { videos: [video('/landscape.mp4', [512, 288], '/landscape-dark.jpg')] },
    },
    991230063: {
      text: 'gif-video',
      media: { videos: [video('/gif.mp4', [320, 320], '/gif-dark.jpg', 'gif')] },
    },
    991230064: {
      text: 'quoting-video',
      quote: {
        text: 'quoted-video',
        author: { name: 'Quoted Fixture', screen_name: 'quotedfixture' },
        media: { videos: [video('/landscape.mp4', [512, 288], '/landscape-white.jpg')] },
      },
    },
  };
  await page.evaluate((answers) => {
    const pageFetch = window.fetch;
    window.fetch = function fixture(input, ...rest) {
      const url = new URL(input instanceof Request ? input.url : input, window.location.href);
      const id = url.pathname.match(/\/status\/(\d+)/)?.[1];
      if (url.hostname === 'api.fxtwitter.com' && id && answers[id]) {
        return Promise.resolve(Response.json({ tweet: answers[id] }));
      }
      return pageFetch.call(this, input, ...rest);
    };
  }, posts);
  const ratio = await page.evaluate(() => window.devicePixelRatio);
  const screen = await page.evaluate(() => [window.innerWidth, window.innerHeight]);
  /** The player of the post's preview, in sight. */
  const playerOf = async (id) => {
    const event = await friend.send(talk, `https://x.com/diracfixture/status/${id}`);
    const item = page.getByTestId('timeline').locator(`[data-message-id="${event}"]`);
    const player = item.locator('iframe[title="Video player"]');
    const reveal = item.getByRole('button', { name: 'View video' });
    await player.or(reveal).first().waitFor(PATIENCE);
    if (await reveal.count()) await reveal.first().click(PATIENCE);
    await player.waitFor(PATIENCE);
    await player.scrollIntoViewIfNeeded(PATIENCE);
    return player;
  };
  /** The player's page is black and its video fills it, inside the screen. */
  const checkLayout = async (player, name) => {
    const frame = await player.boundingBox();
    assert.ok(frame, `${name}: the player has no box`);
    assert.ok(
      frame.x >= 0 && frame.x + frame.width <= screen[0] + 1,
      `${name}: the player lies outside the screen: ${JSON.stringify(frame)} in ${screen}`
    );
    const state = await untilPlayer(
      player,
      `${name}: its video never loaded`,
      (s) => s.readyState >= 1
    );
    assert.equal(state.background, 'rgb(0, 0, 0)', `${name}: the player is not black`);
    assert.deepEqual(state.scrolled, [0, 0], `${name}: the player is scrolled`);
    assert.equal(state.wide, false, `${name}: the player is wider than its frame`);
    // The view's size is whole pixels, the video's box need not be.
    assert.ok(
      state.box?.every((edge, i) => Math.abs(edge - [0, 0, ...state.view][i]) <= 1),
      `${name}: the video does not fill its player: ${JSON.stringify(state)}`
    );
    return state;
  };
  /** A tap in the middle of the player, through Android's input. */
  const tap = async (player) => {
    const box = await player.boundingBox();
    assert.ok(box);
    const x = Math.round((box.x + box.width / 2) * ratio);
    const y = Math.round((box.y + box.height / 2) * ratio);
    await phone.shell(`input tap ${x} ${y}`);
  };
  const plays = (from) => (s) => !s.paused && s.currentTime > from + 0.5 && s.error === null;
  /**
   * The share of the player's place on the screen that is not black, as
   * Android draws it (the page's own screenshots leave the video out).
   */
  const lighted = async (player) => {
    const box = await player.boundingBox();
    assert.ok(box);
    const [x1, y1, x2, y2] = [box.x, box.y, box.x + box.width, box.y + box.height].map((n) =>
      Math.round(n * ratio)
    );
    const { width, pixels } = readScreen(
      execFileSync('adb', ['-s', phone.serial(), 'exec-out', 'screencap'], {
        maxBuffer: 256 * 1024 * 1024,
      })
    );
    let lit = 0;
    let all = 0;
    // Where the top fifth of the player is not black, from left to right:
    // the picture's own width there (the controls lie lower).
    let left = Infinity;
    let right = -Infinity;
    // Clear of the frame's rounded corners, where the card shows.
    const bandTop = y1 + 8;
    const band = y1 + (y2 - y1) / 5;
    for (let y = y1 + 2; y < y2 - 2; y += 3) {
      for (let x = x1 + 2; x < x2 - 2; x += 3) {
        const at = (y * width + x) * 4;
        all += 1;
        if (Math.max(pixels[at], pixels[at + 1], pixels[at + 2]) > 48) {
          lit += 1;
          if (y >= bandTop && y < band) {
            left = Math.min(left, x);
            right = Math.max(right, x);
          }
        }
      }
    }
    return { share: all ? lit / all : 0, span: [left - x1, right - x1] };
  };
  const drawn = async (player) => (await lighted(player)).share;
  /** What the screen shows, as Android draws it. */
  const screenShot = async (name) => {
    if (shots) writeFileSync(join(shots, `${name}.png`), await phone.screenshot());
  };

  const share = (portion) => `${Math.round(portion * 100)}%`;
  /**
   * The player shows its still image before it plays, under the video's own
   * controls and nothing else: the picture is drawn (Android's own capture)
   * across the top of the player, where a black player shows nothing.
   */
  const showsStill = async (player, name, still) => {
    const state = await untilPlayer(
      player,
      `${name}: the player has no still image`,
      (s) => s.poster === `${base}${still}`
    );
    assert.deepEqual(state.over, [], `${name}: something lies over the controls`);
    const drawnAcross = (seen) => seen.span[0] <= seen.span[1];
    // Drawn once fetched: the player fetched it itself.
    let seen = await lighted(player);
    const deadline = Date.now() + 15_000;
    while (!drawnAcross(seen) && Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 250);
      });
      // eslint-disable-next-line no-await-in-loop
      seen = await lighted(player);
    }
    assert.ok(stillsAsked.includes(still), `${name}: the still image was never asked for`);
    assert.ok(drawnAcross(seen), `${name}: the player shows no still (${JSON.stringify(seen)})`);
    return seen;
  };

  /** A video waits for a tap, and a tap plays it, its picture where the still was. */
  const playsOnTap = async (id, name, still) => {
    const player = await playerOf(id);
    const before = await checkLayout(player, name);
    assert.equal(before.paused, true, `${name}: the video plays before a tap`);
    await screenShot(`preview-video-${name}`);
    const shownBefore = await showsStill(player, name, still);
    await screenShot(`preview-video-${name}-still`);
    await tap(player);
    const playing = await untilPlayer(player, `${name}: a tap did not play it`, plays(0));
    // The picture is on the screen: the test pattern fills the video's box.
    const shown = await lighted(player);
    await screenShot(`preview-video-${name}-playing`);
    console.log(
      `preview video ${name}: plays on a tap (${JSON.stringify(playing.size)}), ` +
        `${share(shownBefore.share)} of its place drawn before (still across ` +
        `${JSON.stringify(shownBefore.span)}), ${share(shown.share)} while playing ` +
        `(across ${JSON.stringify(shown.span)})`
    );
    assert.ok(
      shown.share > 0.1,
      `${name}: ${share(shown.share)} of the player is drawn while it plays`
    );
    // Nothing moves when play begins: the video takes the still's place.
    assert.ok(
      shown.span.every((edge, i) => Math.abs(edge - shownBefore.span[i]) <= 4),
      `${name}: the still lay across ${shownBefore.span}, the video across ${shown.span}`
    );
  };
  await playsOnTap(991230061, 'portrait', '/portrait-white.jpg');
  await playsOnTap(991230062, 'landscape', '/landscape-dark.jpg');
  // The other pictures, as they show before a tap.
  await [
    [991230065, 'portrait-dark', '/portrait-dark.jpg'],
    [991230066, 'portrait-color', '/portrait-color.jpg'],
    [991230067, 'landscape-white', '/landscape-white.jpg'],
    [991230068, 'landscape-color', '/landscape-color.jpg'],
  ].reduce(async (previous, [id, name, still]) => {
    await previous;
    const player = await playerOf(id);
    await checkLayout(player, name);
    const seen = await showsStill(player, name, still);
    await screenShot(`preview-video-${name}-still`);
    console.log(`preview video ${name}: still across ${JSON.stringify(seen.span)}`);
  }, Promise.resolve());

  const gif = await playerOf(991230063);
  await checkLayout(gif, 'GIF');
  const gifState = await playerState(gif);
  assert.equal(gifState.poster, `${base}/gif-dark.jpg`, 'GIF: the player has no still image');
  assert.deepEqual(gifState.over, [], 'GIF: something lies over the player');
  await untilPlayer(gif, 'GIF: it does not play by itself', plays(0));
  await screenShot('preview-video-gif');
  console.log('preview video GIF: plays by itself');

  const quoted = await playerOf(991230064);
  await checkLayout(quoted, 'quoted');
  await showsStill(quoted, 'quoted', '/landscape-white.jpg');
  await screenShot('preview-video-quoted-still');
  await tap(quoted);
  const quotedPlaying = await untilPlayer(quoted, 'quoted: a tap did not play it', plays(0));

  // Full screen, as the player's own button asks for it; the video goes on.
  const frame = await (await quoted.elementHandle(PATIENCE))?.contentFrame();
  assert.ok(frame);
  await frame.evaluate(() => document.querySelector('video')?.requestFullscreen());
  const full = await untilPlayer(
    quoted,
    'quoted: no full screen',
    (s) => s.fullscreen && plays(quotedPlaying.currentTime)(s)
  );
  const fullBox = await quoted.boundingBox();
  assert.ok(
    fullBox && fullBox.width >= screen[0] - 1,
    `quoted: the full screen player is ${JSON.stringify(fullBox)} on ${screen}`
  );
  const fullDrawn = await drawn(quoted);
  await screenShot('preview-video-fullscreen');
  assert.ok(fullDrawn > 0.1, `quoted: ${Math.round(fullDrawn * 100)}% drawn in full screen`);
  await frame.evaluate(() => document.exitFullscreen());
  await untilPlayer(quoted, 'quoted: full screen did not end', (s) => !s.fullscreen);
  console.log(`preview video quoted: plays on a tap and in full screen (${full.view})`);
  stopPreviewVideos();
  assert.deepEqual(refused, [], 'the page refused these styles');
};

/** The files in shared storage whose names start with `prefix`. */
const onDevice = async (prefix) =>
  (await phone.shell(`find /sdcard/ -name '${prefix}*' -type f 2>/dev/null`))
    .toString()
    .trim()
    .split('\n')
    .filter(Boolean);

/**
 * The file saved in shared storage since `before` (what `onDevice` listed),
 * by the start of its name (Android's suffix mode gives every download a
 * short suffix): its path and SHA-256, once it has `size` bytes (with `size`
 * null, once its size stopped changing).
 */
const savedOnDevice = async (prefix, size, before, { timeout }) => {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const found = (await onDevice(prefix)).filter((path) => !before.includes(path));
    if (found.length > 1) throw new Error(`more than one ${prefix}: ${found.join(', ')}`);
    if (found.length === 1) {
      // eslint-disable-next-line no-await-in-loop
      const [text] = (await phone.shell(`stat -c %s '${found[0]}'`)).toString().split(/\s/);
      const length = Number(text);
      const complete = size === null ? length > 0 && length === last : length === size;
      last = length;
      if (complete) {
        // eslint-disable-next-line no-await-in-loop
        const [hash] = (await phone.shell(`sha256sum '${found[0]}'`)).toString().split(/\s/);
        return { path: found[0], hash };
      }
    }
    if (Date.now() > deadline) throw new Error(`${prefix} was not saved: ${found.join(', ')}`);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 1000);
    });
  }
};

/** What a file in shared storage holds, as text. */
const readOnDevice = async (path) => (await phone.shell(`cat '${path}'`)).toString();

/**
 * Has the app's backend discover the homeserver at `address` over a
 * connection of the suite's own, as the login screen does. That connection
 * takes the place of the page's: reload the page after it.
 */
const discoverInApp = async (address) => {
  await page.evaluate(installRawLink);
  return page.evaluate(
    (server) =>
      new Promise((resolve) => {
        let send;
        /** @type {any} */ (window)
          .__diracRawLink((down) => {
            if (down?.t !== 'res') return;
            if (down.id === 1 && !down.ok) resolve({ ok: false, error: down.error });
            if (down.id === 1 && down.ok) {
              send({
                t: 'req',
                id: 2,
                account: down.result.account,
                method: 'auth.discover',
                params: { server },
              });
            }
            if (down.id === 2)
              resolve(
                down.ok
                  ? { ok: true, baseUrl: down.result.baseUrl }
                  : { ok: false, error: down.error }
              );
          })
          .then((link) => {
            send = link.send;
            return send({ t: 'req', id: 1, method: 'accounts.beginLogin', params: {} });
          })
          .catch((error) => resolve({ ok: false, error: String(error) }));
        setTimeout(() => resolve({ ok: false, error: 'no answer in 60 s' }), 60_000);
      }),
    address
  );
};

/** The login screen of the homeserver at `address`. */
const openLogin = (address) =>
  page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/login/${encodeURIComponent(address)}/`);

/**
 * Switches the Android debug build to a throwaway token and the rig gateway.
 * This replaces the page's connection, so call it after the UI checks.
 */
const setTestPushToken = async (webPage, token, gateway) => {
  await webPage.evaluate(installRawLink);
  return webPage.evaluate(
    ({ appId, pushToken, url }) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('push.setToken timed out')), 30_000);
        /** @type {any} */ (window)
          .__diracRawLink((response) => {
            if (response.t !== 'res' || response.id !== 1) return;
            clearTimeout(timer);
            if (response.ok) resolve(undefined);
            else reject(new Error('push.setToken failed in the Android backend'));
          })
          .then((link) =>
            link.send({
              t: 'req',
              id: 1,
              method: 'push.setToken',
              params: { platform: 'fcm', appId, token: pushToken, gateway: url },
            })
          )
          .catch((error) => {
            clearTimeout(timer);
            reject(error);
          });
      }),
    { appId: pkg, pushToken: token, url: gateway }
  );
};

const shellArg = (value) => `'${value.replaceAll("'", "'\\''")}'`;

const checkClosedAppPush = async (webPage) => {
  const roomName = `Push room ${randomUUID().slice(0, 8)}`;
  const room = await friend.createRoom({
    name: roomName,
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [me.userId],
  });
  await me.join(room);
  learn(room);

  const token = randomUUID();
  await setTestPushToken(webPage, token, pushGateway);
  try {
    const registered = await eventually(async () => {
      const { pushers } = await me.get('/pushers');
      return pushers.find(
        (pusher) =>
          pusher.pushkey === token &&
          pusher.data?.url === pushGateway &&
          pusher.data?.format === 'event_id_only' &&
          pusher.data?.tag
      );
    });
    const sdk = Number(adb('shell', 'getprop', 'ro.build.version.sdk').trim());
    if (sdk >= 33) adb('shell', 'pm', 'grant', pkg, 'android.permission.POST_NOTIFICATIONS');

    // End the process while preserving the launch state that lets Android
    // deliver a push. Force Stop would put the package in the stopped state.
    await phone.shell('input keyevent KEYCODE_HOME');
    await eventually(async () => {
      await phone.shell(`am kill ${pkg}`);
      return !(await phone.shell(`pidof ${pkg}`)).toString().trim();
    }, PATIENCE);

    const body = `Message after closing Dirac ${randomUUID().slice(0, 8)}`;
    const event = await friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'm.mentions': { user_ids: [me.userId] },
    });
    learn(event);
    const captures = new URL(pushCapture);
    captures.search = new URLSearchParams({ room_id: room, event_id: event }).toString();
    const captured = await eventually(async () => {
      const response = await fetch(captures, { signal: AbortSignal.timeout(5_000) });
      assert.equal(response.status, 200, 'the push gateway capture endpoint failed');
      const records = await response.json();
      return records
        .map(({ notification }) => ({
          notification,
          device: notification.devices.find((entry) => entry.pushkey === token),
        }))
        .find(({ device }) => device);
    }, PATIENCE);
    const { notification, device: target } = captured;
    assert.equal(
      notification.room_id === room && notification.event_id === event,
      true,
      'the gateway received the sent room and event'
    );
    assert.equal(
      target.data.tag === registered.data.tag,
      true,
      'the gateway received the registered account tag'
    );
    const unread = notification.counts ? notification.counts.unread ?? 0 : undefined;
    const inject = async (eventId, highPriority, unreadCount, inRoom = room) => {
      const unreadArg = Number.isInteger(unreadCount) ? ` --ei unread ${unreadCount}` : '';
      const eventArgs =
        eventId == null
          ? ''
          : ` --es room_id ${shellArg(inRoom)} --es event_id ${shellArg(eventId)}`;
      const result = await phone.shell(
        `am broadcast --include-stopped-packages -n ${pkg}/chat.dirac.DiracDebugPushReceiver -a chat.dirac.DEBUG_PUSH` +
          ` --es tag ${shellArg(
            target.data.tag
          )}${eventArgs}${unreadArg} --ez high_priority ${highPriority}`
      );
      assert.match(
        result.toString().match(/Broadcast completed: result=-?\d+/)?.[0] ?? '',
        /result=-1$/,
        'the debug receiver durably recorded the push'
      );
    };
    const shown = (text, matchRoom = false) =>
      eventually(async () => {
        const dump = (await phone.shell('dumpsys notification --noredact')).toString();
        const active =
          dump.split('Notification List:')[1]?.split('Enqueued Notification List:')[0] ?? '';
        return active
          .split('NotificationRecord(')
          .some(
            (record) =>
              record.includes(`pkg=${pkg} `) &&
              (record.includes(text) || (matchRoom && record.includes(roomName)))
          );
      }, PATIENCE);
    assert.equal(
      (await phone.shell(`pidof ${pkg}`)).toString().trim(),
      '',
      'Dirac is still closed'
    );
    const send = (text) =>
      friend.sendEvent(room, 'm.room.message', {
        msgtype: 'm.text',
        body: text,
        'm.mentions': { user_ids: [me.userId] },
      });
    if (pushWithoutNotifier) {
      await checkAndroidPushWithoutNotifier({ phone, pkg, event, send, inject });
      return;
    }
    await inject(event, notification.prio !== 'low', unread);
    await shown(body, true);
    console.log('app closed, message arrives, notification shown');
    if (pushWake) {
      // Runs last: it reboots the device, which ends the page and the
      // device connection.
      // A second conversation, for alerts the queue keeps while the first
      // one's oldest collapse.
      const elsewhereName = `Second room ${randomUUID().slice(0, 8)}`;
      const elsewhere = await friend.createRoom({
        name: elsewhereName,
        preset: 'trusted_private_chat',
        is_direct: true,
        invite: [me.userId],
      });
      await me.join(elsewhere);
      learn(elsewhere);
      await checkAndroidPushWake({
        phone,
        pkg,
        send,
        inject: (id, high) => inject(id, high, 1),
        sendElsewhere: (text) =>
          friend.sendEvent(elsewhere, 'm.room.message', {
            msgtype: 'm.text',
            body: text,
            'm.mentions': { user_ids: [me.userId] },
          }),
        injectElsewhere: (id, high) => inject(id, high, 1, elsewhere),
        elsewhereName,
        shown,
        adb,
        roomName,
        homeserverReachable: (on) =>
          on
            ? adb('reverse', `tcp:${proxy.port}`, `tcp:${proxy.port}`)
            : adb('reverse', '--remove', `tcp:${proxy.port}`),
      });
    }
  } finally {
    await me.post('/pushers/set', { app_id: pkg, pushkey: token, kind: null }).catch(() => {
      console.warn('the throwaway test pusher could not be removed');
    });
  }
};

const run = async () => {
  // The starts run before the page is driven at all (checkAndroidStarts).
  if (part === 'starts') return;
  // The UI comes from Tauri's own origin, with no service worker.
  const href = await page.evaluate(() => window.location.href);
  assert.ok(href.startsWith(origin), `loaded from ${href}`);
  assert.ok(!(await page.evaluate(() => !!navigator.serviceWorker?.controller)));
  // Let the login page attach before the suite takes over its connection.
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);

  // The https and cleartext steps, once per server: in the part 'navfiles'.
  if (doing('navfiles')) {
    if (tlsStep) {
      // Android's own verifier decides, with what the device trusts: the
      // authority in the user store makes one certificate good, and nothing
      // makes the self-signed one good. The login screen opens only for
      // homeservers the app's config.json allows.
      const shown = await page.evaluate(
        async (addresses) => {
          const config = await fetch('config.json').then((answer) => answer.json());
          return addresses.every(
            (address) =>
              config.allowCustomHomeservers || (config.homeserverList ?? []).includes(address)
          );
        },
        [trustedTls, untrustedTls]
      );
      if (shown) {
        // The screen says why it does not go on, and the app keeps running.
        await openLogin(untrustedTls);
        await page.getByText("The homeserver's certificate was refused").waitFor(PATIENCE);
        await shot('0-certificate-refused');
        assert.ok(adb('shell', 'pidof', pkg).trim(), 'the app stopped');
        // The form shows once the homeserver was found, over TLS throughout:
        // the address's well-known names itself. Its certificate comes from
        // the authority this suite installed as a user's (decided: the app
        // trusts authorities the user or a device administrator installed),
        // so this fails if a change of the verifier or of the network
        // security configuration stops trusting them.
        await openLogin(trustedTls);
        await page.waitForFunction(
          () =>
            document.querySelector('input[name="usernameInput"]') &&
            !document.body.innerText.includes('Looking for the homeserver') &&
            !document.querySelector('[aria-label="Looking for the homeserver…"]') &&
            !document.body.innerText.includes('certificate was refused'),
          null,
          PATIENCE
        );
        console.log(
          `https: ${trustedTls} trusted (user-installed authority), ${untrustedTls} refused on the login screen`
        );
      } else {
        const trusted = await discoverInApp(trustedTls);
        assert.deepEqual(
          trusted,
          { ok: true, baseUrl: `${trustedTls}/` },
          `a homeserver whose certificate comes from a user-installed authority must work: ${JSON.stringify(
            trusted
          )}`
        );
        const refused = await discoverInApp(untrustedTls);
        assert.equal(refused.error?.code, 'certificate', JSON.stringify(refused));
        assert.ok(adb('shell', 'pidof', pkg).trim(), 'the app stopped');
        console.log(
          `https: ${trustedTls} trusted, ${untrustedTls} refused; note: the login screen part needs both addresses in config.json's homeserverList`
        );
      }
    } else {
      console.log(
        'note: ANDROID_TEST_TLS and ANDROID_TEST_TLS_CA are not set; the https step was skipped'
      );
    }

    // Cleartext reaches this device only, as when the WebView made these
    // requests: an http homeserver anywhere else is refused before anything is
    // sent (a documentation address, so nothing could answer anyway), while
    // the whole suite runs over http to the loopback address.
    const offDevice = await discoverInApp('http://192.0.2.10:8008');
    assert.equal(offDevice.error?.code, 'insecure', JSON.stringify(offDevice));
    assert.equal(offDevice.error?.message, 'This server does not use a secure connection.');
    console.log(`http: refused off the device, used on it (${homeserver})`);
  }

  // The packaged test config allows only the rig's homeservers. Add the
  // ephemeral proxy to that list for this WebView session.
  await page.addInitScript((address) => {
    const fetchResource = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      const response = await fetchResource(input, init);
      if (url.origin !== location.origin || url.pathname !== '/config.json') return response;
      const config = await response.json();
      return Response.json({
        ...config,
        homeserverList: [...(config.homeserverList ?? []), address],
      });
    };
  }, appHomeserver);
  // The probes replaced the app's connection. Reload once to attach again.
  await page.reload();

  // The form must be the one of the homeserver under test before anything
  // is typed: the app opens on the default homeserver's page.
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/login/${encodeURIComponent(appHomeserver)}/`);
  await page.waitForFunction(
    (hs) =>
      Array.from(document.querySelectorAll('input')).some((input) => input.value === hs) &&
      !document.body.innerText.includes('Looking for the homeserver') &&
      !document.querySelector('[aria-label="Looking for the homeserver…"]'),
    appHomeserver,
    PATIENCE
  );
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();

  const row = page.locator(`[data-room-id="${talk}"]`).getByText('Talk', { exact: true });
  if (pushWithoutNotifier || pushOnly) {
    await row.waitFor(PATIENCE);
    await checkClosedAppPush(page);
    return;
  }
  const showRoomList = async () => {
    await page.evaluate(() => {
      window.location.hash = '#/home/';
    });
    await page.getByTestId('timeline').waitFor({ ...PATIENCE, state: 'detached' });
    await row.waitFor(PATIENCE);
  };
  await row.waitFor(PATIENCE);
  // Android 13 and later ask once after sign-in whether Dirac may notify; the
  // page does not draw while Android's dialog covers it.
  const allow = async () => {
    await pressSystemButton(/^Allow$/i, { timeout: 30_000 });
    await eventually(
      async () =>
        /android\.permission\.POST_NOTIFICATIONS: granted=true/.test(
          (await phone.shell(`dumpsys package ${pkg}`)).toString()
        ),
      { timeout: 10_000 }
    );
  };
  // The dialog can miss a tap while it opens on a busy machine.
  await allow().catch(allow);
  await shot('1-room-list');
  // A fresh install on Android asks once whether media loads on mobile data,
  // whatever the network. "Always" keeps what media did before the question.
  const prompt = page.getByText('When should pictures and videos load automatically?');
  await prompt.waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Always', exact: true }).click();
  await prompt.waitFor({ ...PATIENCE, state: 'hidden' });

  if (previewVideosOnly || part === 'videos') {
    await row.click(PATIENCE);
    await page.getByTestId('timeline').getByText('morning from the other side').waitFor(PATIENCE);
    await checkPreviewVideos();
    return;
  }
  if (callPermissionsOnly) {
    await row.click(PATIENCE);
    await checkCallPermissions(page.getByTestId('room-call'));
    await endPermissionTestCall();
    await checkVideoCallPermission();
    return;
  }

  await phone.shell('settings put system accelerometer_rotation 0');
  await phone.shell('settings put system user_rotation 0');
  await page.waitForFunction(() => window.innerWidth < window.innerHeight, undefined, PATIENCE);

  // What the parts after sign-in share.
  const inFront = async () =>
    (await phone.shell('dumpsys activity activities'))
      .toString()
      .split('\n')
      .some((line) => /ResumedActivity/.test(line) && line.includes(`${pkg}/`));
  const running = async () => (await phone.shell(`pidof ${pkg}`)).toString().trim();
  const appProcess = await running();
  const message = page.getByTestId('timeline').getByText('morning from the other side');
  // Back by the edge swipe where the emulator navigates by gestures, which
  // goes through the predictive back callbacks; by the Back key otherwise.
  const gestures =
    (await phone.shell('settings get secure navigation_mode')).toString().trim() === '2';
  const screenSize = (await phone.shell('wm size')).toString().match(/(\d+)x(\d+)\s*$/);
  assert.ok(screenSize, 'no screen size');
  const [width, height] = [Number(screenSize[1]), Number(screenSize[2])];
  const makeBack = systemBack({
    shell: (command) => phone.shell(command),
    pkg,
    press: () =>
      gestures
        ? phone.shell(
            `input touchscreen swipe 2 ${Math.round(height / 2)} ${Math.round(
              width * 0.6
            )} ${Math.round(height / 2)} 300`
          )
        : phone.shell('input keyevent 4'),
  });
  const back = (from = page) => makeBack(from);
  console.log(`Back by ${gestures ? 'gesture' : 'key'}`);
  const reopen = async () => {
    await phone.shell(
      `am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${pkg}/.MainActivity`
    );
    await eventually(inFront, { timeout: 15_000 });
    assert.equal(await running(), appProcess, 'leaving the app ended it');
  };
  const composer = page.locator('[data-editable-name="RoomInput"]');
  const keyboardShown = async () =>
    /mInputShown=true/.test((await phone.shell('dumpsys input_method')).toString());
  const picker = page.getByText('Share', { exact: true }).first();
  const timeline = page.getByTestId('timeline');
  // The refused share on a cold start ends the page: it runs last, with the
  // copy the part 'navfiles' leaves in the app's cache.
  let coldRefusal = async () => {};

  if (doing('navfiles')) {
    // Back goes back in the app while there is somewhere to go back to, as
    // from a room to the room list. On the room list it leaves the app, which
    // stays in the background as after Home: signing in left none of the
    // sign-in pages in the history, where Back used to land and be sent
    // straight back to the room list. Opened again, the app shows the room
    // list as it was, still signed in.
    await row.click();
    await message.waitFor(PATIENCE);
    await message.scrollIntoViewIfNeeded(PATIENCE);
    // Send a stationary hold through Android's input dispatcher. The
    // landscape test below exercises the drawer's insets separately.
    const target = await message.boundingBox();
    assert.ok(target, 'the message has a screen position');
    const ratio = await page.evaluate(() => window.devicePixelRatio);
    const x = Math.round((target.x + target.width / 2) * ratio);
    const y = Math.round((target.y + target.height / 2) * ratio);
    await phone.shell(`input touchscreen swipe ${x} ${y} ${x} ${y} 750`);
    const heldDrawer = page.locator('[data-vaul-drawer][data-state="open"]');
    await heldDrawer.waitFor(PATIENCE);
    await phone.shell('input keyevent 4');
    await heldDrawer.waitFor({ ...PATIENCE, state: 'hidden' });
    await message.waitFor(PATIENCE);
    console.log('native long press: message actions opened and closed');
    // With the keyboard up, Back would only close the keyboard.
    await page.evaluate(() => /** @type {HTMLElement | null} */ (document.activeElement)?.blur());
    await eventually(
      async () => !/mInputShown=true/.test((await phone.shell('dumpsys input_method')).toString()),
      { timeout: 15_000 }
    );
    await back();
    await page.getByTestId('timeline').waitFor({ ...PATIENCE, state: 'detached' });
    await row.waitFor(PATIENCE);
    assert.ok(await inFront(), 'Back from a room left the app');
    const navScrim = page.getByRole('button', { name: 'Close navigation' });

    assert.equal(await page.evaluate(() => window.history.state?.idx), 0);
    await back();
    await eventually(async () => !(await inFront()), { timeout: 5_000 });
    await reopen();

    // The header opens the list without changing the route. System Back
    // leaves in one gesture even though the room entry has a predecessor.
    await row.click();
    const backTimeline = page.getByTestId('timeline');
    await backTimeline.getByText('morning from the other side').waitFor(PATIENCE);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await navScrim.waitFor(PATIENCE);
    assert.ok(await navScrim.isEnabled());
    assert.ok((await page.evaluate(() => window.history.state?.idx)) > 0);
    await back();
    await eventually(async () => !(await inFront()), { timeout: 5_000 });
    await reopen();
    await navScrim.click();

    // A room restored as the first entry still has a visible timeline.
    // Its list can open without navigating away or unmounting the draft.
    const roomUrl = page.url();
    await page.evaluate(() => window.history.replaceState({ ...window.history.state, idx: 0 }, ''));
    await page.reload();
    await backTimeline.getByText('morning from the other side').waitFor(PATIENCE);
    assert.equal(await page.evaluate(() => window.history.state?.idx), 0);
    const draft = 'unsent through Android Back';
    const composerEdges = () =>
      composer.evaluate((editor) => {
        // The app's first element with a box of its own: what only groups the
        // app under a banner has none, nor has the banner's place without one.
        const boxOf = (el) =>
          getComputedStyle(el).display === 'contents'
            ? [...el.children].map(boxOf).find(Boolean)
            : el;
        const first = [...document.getElementById('root').children].map(boxOf).find(Boolean);
        const { bottom } = first.getBoundingClientRect();
        // The phone's page reaches under the navigation bar and pads itself
        // clear of it.
        const page = document.querySelector('[data-testid="client-content"]');
        const inset = page ? parseFloat(getComputedStyle(page).paddingBottom) : 0;
        return {
          bottom,
          height: window.innerHeight,
          gap: bottom - inset - editor.getBoundingClientRect().bottom,
        };
      });
    const beforeKeyboard = await composerEdges();
    await composer.click();
    await composer.fill(draft);
    await eventually(keyboardShown, { timeout: 15_000 });
    await eventually(async () => {
      const { bottom, height: viewHeight, gap } = await composerEdges();
      return (
        viewHeight < beforeKeyboard.height &&
        Math.abs(bottom - viewHeight) < 2 &&
        Math.abs(gap - beforeKeyboard.gap) < 3
      );
    }, PATIENCE);
    await phone.shell('input keyevent 4');
    await eventually(async () => !(await keyboardShown()), { timeout: 15_000 });
    assert.equal(page.url(), roomUrl, 'first Back changed the room with the keyboard open');
    assert.ok(await navScrim.isDisabled(), 'first Back opened the list with the keyboard open');
    await composer.getByText(draft).waitFor(PATIENCE);
    await back();
    await eventually(() => navScrim.isEnabled(), PATIENCE);
    assert.ok(await inFront(), 'Back from the restored room left the app');
    assert.equal(page.url(), roomUrl);
    await row.click();
    await composer.getByText(draft).waitFor(PATIENCE);

    // A stray non-router entry on the list also leaves in one gesture.
    await showRoomList();
    await page.evaluate(() => window.history.pushState(null, '', window.location.href));
    const leftAt = await back();
    await eventually(async () => !(await inFront()), { timeout: 5_000 });
    assert.equal(await running(), appProcess, 'leaving the app ended it');

    // Watch the native backend's requests. The page can be frozen in the
    // background and therefore cannot be used to tell if the backend synced.
    // Leave the next poll open deliberately and watch the app cancel it.
    proxy.holdSync(true);
    await friend.send(talk, 'wake the background sync');
    await eventually(() => proxy.heldSyncCount() > 0, { timeout: 20_000 });
    // A poll that gets no answer is given up when its answer is due, and
    // another goes at once: syncing has stopped only once none is open and
    // none came for a while.
    const stoppedAt = await eventually(
      () => {
        const { came, ended } = proxy.heldSyncTimes();
        return proxy.heldSyncCount() === 0 && Date.now() - Math.max(came, ended) >= 3_000
          ? ended
          : undefined;
      },
      { timeout: 45_000 }
    );
    const held = proxy
      .heldSyncTimes()
      .log.map(
        ({ came, ended }) => `${came - leftAt}-${ended === undefined ? '?' : ended - leftAt}`
      );
    console.log(`background sync: held polls, ms after leaving: ${held.join(' ')}`);
    assert.ok(
      stoppedAt - leftAt >= 27_000,
      `the app stopped syncing before the grace period (${stoppedAt - leftAt} ms after it left)`
    );
    proxy.holdSync(false);
    const polls = proxy.syncCount();
    const quietUntil = Date.now() + 2_000;
    await eventually(
      () => {
        assert.equal(proxy.syncCount(), polls, 'sync restarted while the app was still hidden');
        return Date.now() >= quietUntil;
      },
      { timeout: 5_000 }
    );
    const backgroundText = 'received when the app returns to the foreground';
    await friend.send(talk, backgroundText);

    await reopen();
    await row.waitFor(PATIENCE);
    await eventually(() => proxy.syncCount() > polls, PATIENCE);
    await row.click();
    await page.getByTestId('timeline').getByText(backgroundText).waitFor(PATIENCE);
    await showRoomList();
    await shot('1-room-list-again');

    // Search, open a result far down, and go back by the system's Back: the
    // same search at the same place, its rows on screen in every frame.
    const logbook = await me.createRoom({ name: 'Logbook', preset: 'public_chat' });
    for (let i = 1; i <= 70; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await me.send(logbook, `Dropped anchor at mooring ${i}`);
    }
    await page.evaluate(() => {
      window.location.hash = '#/home/search/?term=anchor';
    });
    const searchRows = page.getByTestId('search-result');
    await eventually(
      async () => {
        if ((await searchRows.filter({ hasText: 'Dropped anchor' }).count()) > 0) return true;
        await page
          .locator('input[name="searchInput"]')
          .press('Enter')
          .catch(() => {});
        // Up to 2 s for the answer before Enter again.
        await searchRows
          .filter({ hasText: 'Dropped anchor' })
          .first()
          .waitFor({ timeout: 2_000 })
          .catch(() => {});
        return false;
      },
      { timeout: 120_000 }
    );
    const searchScroller = () =>
      page.evaluate(() => {
        const first = document.querySelector('[data-testid="search-result-group"]');
        let scroller = first?.parentElement ?? null;
        while (
          scroller &&
          !(
            scroller.scrollHeight > scroller.clientHeight + 1 &&
            ['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)
          )
        ) {
          scroller = scroller.parentElement;
        }
        return scroller ? Math.round(scroller.scrollTop) : -1;
      });
    const rowsInView = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('[data-testid="search-result"]')]
          .filter((row) => {
            const box = row.getBoundingClientRect();
            return box.bottom > 0 && box.top < window.innerHeight;
          })
          .map((row) => row.getAttribute('data-event-id'))
      );
    for (let i = 0; i < 8; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const shown = await searchRows.count();
      // eslint-disable-next-line no-await-in-loop
      await searchRows.last().scrollIntoViewIfNeeded();
      // Up to 1.2 s for the next page of results.
      // eslint-disable-next-line no-await-in-loop
      await page
        .waitForFunction(
          (count) => document.querySelectorAll('[data-testid="search-result"]').length > count,
          shown,
          { timeout: 1_200 }
        )
        .catch(() => {});
    }
    const farId = await searchRows.evaluateAll((rows) =>
      rows.map((row) => row.getAttribute('data-event-id')).at(-3)
    );
    const farRow = page.locator(`[data-testid="search-result"][data-event-id="${farId}"]`);
    await farRow.scrollIntoViewIfNeeded();
    await page.waitForTimeout(600);
    const placeBefore = await searchScroller();
    assert.ok(placeBefore > 500, `the result is not far down: ${placeBefore}`);
    const rowBefore = Math.round((await farRow.boundingBox())?.y ?? -1);
    // Pressed where it is: a click by the driver would scroll it first.
    await farRow.evaluate((element) =>
      [...element.querySelectorAll('button')]
        .find((button) => button.innerText.trim() === 'Open')
        ?.click()
    );
    await page.getByTestId('room-title').getByText('Logbook').waitFor(PATIENCE);
    await page.evaluate(() => {
      const frames = [];
      const w = /** @type {any} */ (window);
      w.searchFrames = frames;
      const sample = () => {
        if (document.querySelector('input[name="searchInput"]')) {
          frames.push(document.querySelectorAll('[data-testid="search-result"]').length);
        }
        if (frames.length < 60) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await back();
    await page.locator('input[name="searchInput"]').waitFor(PATIENCE);
    await page.waitForTimeout(2_000);
    const searchFrames = await page.evaluate(() => /** @type {any} */ (window).searchFrames);
    const placeAfter = await searchScroller();
    assert.ok(await inFront(), 'Back from a search result left the app');
    assert.deepEqual(
      searchFrames.filter((rows) => rows === 0),
      [],
      `frames without results after Back: ${JSON.stringify(searchFrames)}`
    );
    assert.ok(
      (await rowsInView()).includes(farId),
      `the opened result is not on screen after Back: list at ${await searchScroller()}, was ${placeBefore}; ${
        (await rowsInView()).length
      } rows on screen`
    );
    const rowAfter = Math.round((await farRow.boundingBox())?.y ?? -1);
    assert.ok(
      Math.abs(rowAfter - rowBefore) < 4,
      `the opened result came back at ${rowAfter} px, left at ${rowBefore} (list at ${placeAfter}, was ${placeBefore})`
    );
    const searchFocused = await page.evaluate(
      () => document.activeElement === document.querySelector('input[name="searchInput"]')
    );
    assert.ok(!searchFocused, 'Back from a search result focused the search box');
    assert.ok(!(await keyboardShown()), 'Back from a search result opened the keyboard');
    console.log(`search: Back from a result returned to the same place (${placeAfter} px)`);
    await showRoomList();

    // In both orientations the app keeps clear of the status bar, the
    // navigation bar and the camera cutout that Android reports to it, also
    // after a reload. Landscape used to have the status bar and the cutout
    // over the app: the WebView's own safe-area insets follow the cutout alone.
    const edges = () =>
      page.evaluate(() => {
        const sides = ['top', 'right', 'bottom', 'left'];
        const root = getComputedStyle(document.documentElement);
        const reported = Object.fromEntries(
          sides.map((side) => [side, parseFloat(root.getPropertyValue(`--android-inset-${side}`))])
        );
        const probe = document.createElement('div');
        probe.style.cssText =
          'position:fixed;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)';
        document.body.append(probe);
        const padding = getComputedStyle(probe);
        const env = {
          top: parseFloat(padding.paddingTop),
          right: parseFloat(padding.paddingRight),
          bottom: parseFloat(padding.paddingBottom),
          left: parseFloat(padding.paddingLeft),
        };
        probe.remove();
        // What the app draws its content in. On a phone the layers reach
        // under the bars and pad themselves clear of them: the rail's padding
        // box gives the top, the bottom and the left, the page's the right.
        const boxOf = (el) =>
          getComputedStyle(el).display === 'contents'
            ? [...el.children].map(boxOf).find(Boolean)
            : el;
        const first = [...document.getElementById('root').children].map(boxOf).find(Boolean);
        const whole = first.getBoundingClientRect();
        const rail = document.querySelector('[data-testid="client-rail"]');
        const page = document.querySelector('[data-testid="client-content"]');
        let app = { top: whole.top, bottom: whole.bottom, left: whole.left, right: whole.right };
        if (rail && page) {
          const box = rail.getBoundingClientRect();
          const pad = getComputedStyle(rail);
          app = {
            top: box.top + parseFloat(pad.paddingTop),
            bottom: box.bottom - parseFloat(pad.paddingBottom),
            left: box.left + parseFloat(pad.paddingLeft),
            right: whole.right - parseFloat(getComputedStyle(page).paddingRight),
          };
        }
        const header = Array.from(document.querySelectorAll('header')).find(
          (element) => element.getBoundingClientRect().height > 0
        );
        return {
          width: window.innerWidth,
          height: window.innerHeight,
          reported,
          env,
          app: { top: app.top, right: app.right, bottom: app.bottom, left: app.left },
          header: header && header.getBoundingClientRect().top,
        };
      });
    const keepsClear = async (name, landscape) => {
      const seen = await edges();
      console.log(`edges ${name}: ${JSON.stringify(seen)}`);
      assert.equal(seen.width > seen.height, landscape, name);
      ['top', 'right', 'bottom', 'left'].forEach((side) =>
        assert.ok(Number.isFinite(seen.reported[side]), `${name}: no ${side} inset reported`)
      );
      // The status bar is reported in both orientations.
      assert.ok(seen.reported.top > 0, name);
      const gap = {
        top: seen.app.top,
        right: seen.width - seen.app.right,
        bottom: seen.height - seen.app.bottom,
        left: seen.app.left,
      };
      ['top', 'right', 'bottom', 'left'].forEach((side) => {
        const expected = Math.max(seen.reported[side], seen.env[side]);
        assert.ok(
          Math.abs(gap[side] - expected) < 1,
          `${name}: ${side}: ${gap[side]} vs ${expected}`
        );
      });
      assert.ok(seen.header >= gap.top - 0.5, `${name}: the header is under the status bar`);
      if (shots) writeFileSync(join(shots, `2-${name}.png`), await phone.screenshot());
      return seen;
    };
    const turn = async (rotation, settled) => {
      await phone.shell('settings put system accelerometer_rotation 0');
      await phone.shell(`settings put system user_rotation ${rotation}`);
      await eventually(
        async () => {
          const seen = await edges();
          return seen.width > seen.height === (rotation !== 0) && settled(seen.reported);
        },
        { timeout: 15_000 }
      );
    };
    const portraitInsets = (reported) =>
      reported.left === 0 && reported.right === 0 && reported.top > 0;
    await turn(0, portraitInsets);
    await keepsClear('portrait', false);
    await turn(1, (reported) => reported.left + reported.right > 0);
    const landscape = await keepsClear('landscape', true);
    assert.ok(landscape.width > 750, 'Find Rooms needs the wide layout for this check');
    const listUrl = page.url();
    await page.getByTestId('find-room-bar').click(PATIENCE);
    const findRooms = page.getByPlaceholder('Search rooms, direct chats and spaces by name');
    // Tap the search field and wait for the IME to open. The first Back
    // dismisses the keyboard, and the next Back dismisses Find Rooms.
    await findRooms.click(PATIENCE);
    await eventually(keyboardShown, { timeout: 15_000 });
    await phone.shell('input keyevent 4');
    await eventually(async () => !(await keyboardShown()), { timeout: 15_000 });
    await findRooms.waitFor(PATIENCE);
    await phone.shell('input keyevent 4');
    await findRooms.waitFor({ ...PATIENCE, state: 'detached' });
    assert.ok(await inFront(), 'Back from wide Find Rooms left the app');
    assert.equal(page.url(), listUrl, 'Back from wide Find Rooms changed the route');
    await turn(
      3,
      (reported) =>
        reported.left === landscape.reported.right && reported.right === landscape.reported.left
    );
    await keepsClear('landscape-reversed', true);

    // The insets are ready even on the first frame with the app header in a
    // fresh document, before another Android insets dispatch can correct it.
    await page.addInitScript(() => {
      if (window !== window.top) return;
      const frame = () => {
        if (!document.querySelector('#root header')) {
          requestAnimationFrame(frame);
          return;
        }
        document.documentElement.dataset.firstAppTop = getComputedStyle(document.documentElement)
          .getPropertyValue('--android-inset-top')
          .trim();
      };
      requestAnimationFrame(frame);
    });
    await page.reload();
    await row.waitFor(PATIENCE);
    await page.waitForFunction(
      () => document.documentElement.hasAttribute('data-first-app-top'),
      undefined,
      PATIENCE
    );
    const reloaded = await keepsClear('landscape-reloaded', true);
    const firstTop = await page.locator('html').getAttribute('data-first-app-top');
    assert.equal(
      parseFloat(firstTop ?? ''),
      reloaded.reported.top,
      'the status bar inset on the first frame'
    );

    await row.click();
    // Long-press a message to open its bottom sheet, which is portaled
    // outside the already-inset app root.
    await message.waitFor(PATIENCE);
    await message.scrollIntoViewIfNeeded(PATIENCE);
    const box = await message.boundingBox();
    assert.ok(box);
    const touch = await page.context().newCDPSession(page);
    try {
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
      });
      const drawer = page.locator('[data-vaul-drawer][data-state="open"]');
      await drawer.waitFor(PATIENCE);
      // The sheet reaches the screen's bottom edge; its padding keeps its
      // content above the navigation bar.
      const padding = await drawer.evaluate((el) => {
        const { left, right, bottom, paddingBottom } = getComputedStyle(el);
        return {
          left: parseFloat(left),
          right: parseFloat(right),
          bottom: parseFloat(bottom) + parseFloat(paddingBottom),
        };
      });
      assert.ok(padding.left >= Math.max(reloaded.reported.left, reloaded.env.left) - 0.5);
      assert.ok(padding.right >= Math.max(reloaded.reported.right, reloaded.env.right) - 0.5);
      assert.ok(padding.bottom >= Math.max(reloaded.reported.bottom, reloaded.env.bottom) - 0.5);
      if (shots) writeFileSync(join(shots, '2-landscape-drawer.png'), await phone.screenshot());
    } finally {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await touch.detach();
    }
    await phone.shell('input keyevent 4');
    await page
      .locator('[data-vaul-drawer][data-state="open"]')
      .waitFor({ ...PATIENCE, state: 'hidden' });
    await turn(0, portraitInsets);
    await showRoomList();
    await keepsClear('portrait-again', false);

    // The page cannot read or write any file through the fs plugin, which the
    // app no longer has, nor open a document through the backend's own
    // Android side: the backend keeps account data and keys in the app's
    // directories and saves files itself.
    const probes = await page.evaluate(async () => {
      const { invoke } = window.__TAURI_INTERNALS__;
      const outcome = (p) =>
        p.then(
          () => 'allowed',
          (e) => `refused: ${String(e)}`
        );
      const data = await invoke('plugin:path|resolve_directory', { directory: 14 });
      const config = await invoke('plugin:path|resolve_directory', { directory: 13 });
      const write = (path) =>
        invoke('plugin:fs|write_file', new Uint8Array([1, 2, 3]), {
          headers: { path: encodeURIComponent(path), options: JSON.stringify({}) },
        });
      const registry = `${data}/backend/values/registry.json`;
      return {
        readKeys: await outcome(invoke('plugin:fs|read_file', { path: registry })),
        writeData: await outcome(write(`${data}/backend/values/probe`)),
        writeConfig: await outcome(write(`${config}/probe`)),
        // The plugin hands a URL to Android's ContentResolver without its
        // scope: a file:// URL reached the app's private files that way.
        writeFileUrl: await outcome(write(`file://${data}/backend/values/probe`)),
        writeContent: await outcome(
          write(
            'content://com.android.externalstorage.documents/document/primary%3ADownload%2Fprobe'
          )
        ),
        saveDialog: await outcome(invoke('plugin:dialog|save', { options: {} })),
        exists: await outcome(invoke('plugin:fs|exists', { path: registry })),
        openDialog: await outcome(invoke('plugin:dialog|open', { options: {} })),
        // Both spellings: Tauri checks the name a call asks for before it
        // maps it to the Kotlin method.
        openPicked: await outcome(
          invoke('plugin:dirac-host-tauri|openPicked', {
            uri: 'content://com.android.externalstorage.documents/document/primary%3ADownload%2Fprobe',
          })
        ),
        open_picked: await outcome(
          invoke('plugin:dirac-host-tauri|open_picked', {
            uri: 'content://com.android.externalstorage.documents/document/primary%3ADownload%2Fprobe',
          })
        ),
      };
    });
    console.log(`fs probes: ${JSON.stringify(probes)}`);
    // Every call is refused by the command ACL: the share target copies shared
    // files for the backend, and the backend saves files. A release build
    // words a missing plugin and a denied one alike; a debug build (with
    // ANDROID_TEST_ORIGIN) says the fs plugin is not registered at all.
    // scripts/app-permissions.test.mjs checks that nothing grants either.
    for (const [what, result] of Object.entries(probes)) {
      assert.match(result, /^refused: .*not allowed\b/, `${what}: ${result}`);
      if (!/by ACL/.test(result) && /^(readKeys|write|exists)/.test(what)) {
        assert.match(result, /Plugin not found/, `${what}: ${result}`);
      }
    }

    // Plain http goes only to the hosts the app's network security config
    // names (scripts/prepare-android.mjs). If wry ever gives up on a media
    // answer, the webview asks the network for http://dirac-media.localhost/
    // itself: a *.localhost name on the homeserver's port must not get through.
    const blocked = [];
    const onFailed = (request) => {
      if (request.url().includes('dirac-probe.localhost'))
        blocked.push(request.failure()?.errorText);
    };
    page.on('requestfailed', onFailed);
    const cleartext = await page.evaluate(async (port) => {
      const get = (host) =>
        fetch(`http://${host}:${port}/_matrix/client/versions`).then(
          (r) => `status ${r.status}`,
          (e) => `failed: ${String(e)}`
        );
      return { named: await get('127.0.0.1'), other: await get('dirac-probe.localhost') };
    }, new URL(homeserver).port);
    console.log(`cleartext: ${JSON.stringify(cleartext)}`);
    assert.equal(cleartext.named, 'status 200');
    assert.match(cleartext.other, /^failed/);
    // The name resolves to this device, where the homeserver answers: what
    // stops the request is the cleartext policy, as the webview reports it.
    page.off('requestfailed', onFailed);
    assert.deepEqual(blocked, ['net::ERR_CLEARTEXT_NOT_PERMITTED']);

    // A picture shared from another app goes to a room: the share target
    // copies it into the app's cache, and the backend takes it from there by
    // its ID, deletes the copy, and sends it.
    const sharedPicture = png(80, [30, 90, 160]);
    const sharedName = `dirac-share-${Date.now()}.png`;
    const sharedPath = `/sdcard/Pictures/${sharedName}`;
    await phone.push(sharedPicture, sharedPath);
    await phone.shell(
      `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${sharedPath}`
    );
    const sharedId = await eventually(async () => {
      const found = await phone.shell(
        `content query --uri content://media/external/images/media --projection _id --where "_display_name='${sharedName}'"`
      );
      return /_id=(\d+)/.exec(found.toString())?.[1];
    });
    const sharedUri = `content://media/external/images/media/${sharedId}`;
    // The share target logs each copy it makes; only what this share logs counts.
    await phone.shell('logcat -c');
    // An app that shares passes the stream with a read grant, which the system
    // carries in the intent's clip data. `am` does not move the stream there,
    // so the address goes in the intent's data too, which is what it grants.
    const shareStarted = await phone.shell(
      `am start -a android.intent.action.SEND -d ${sharedUri} -t image/png --eu android.intent.extra.STREAM ${sharedUri} --grant-read-uri-permission -p ${pkg}`
    );
    console.log(`share intent: ${shareStarted.toString().trim()}`);
    await picker.waitFor(PATIENCE).catch(async (error) => {
      const log = await phone.shell('logcat -d -s ShareTarget:*');
      console.log(`share log: ${log.toString().split('\n').slice(-15).join(' | ')}`);
      console.log(scrub(`share console: ${shareConsole.join(' | ')}`));
      throw error;
    });
    await page.getByText('Talk', { exact: true }).last().click();
    await page.getByText(sharedName).first().waitFor(PATIENCE);
    // The draft left in this room through Android Back is kept, across the
    // reload since too; the caption replaces it.
    const shareComposer = page.locator('[data-editable-name="RoomInput"]');
    await shareComposer.getByText('unsent through Android Back').waitFor(PATIENCE);
    await shareComposer.click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('shared from another app');
    await page.keyboard.press('Enter');
    const sharedEvent = await eventually(
      async () =>
        (
          await friend.latest(talk)
        ).find((e) => e.sender === me.userId && e.content?.body === 'shared from another app'),
      { timeout: PATIENCE.timeout, every: 500 }
    );
    assert.equal(sharedEvent.content.msgtype, 'm.image');
    assert.equal(sharedEvent.content.filename, sharedName);
    assert.equal(sharedEvent.content.info?.size, sharedPicture.length);
    // A shared file's copy, as the backend serves it to the page: one byte of
    // it, and the whole size it states.
    const servedCopy = (id) =>
      page.evaluate(async (copy) => {
        const base = window.__TAURI_INTERNALS__.convertFileSrc('', 'dirac-media');
        const response = await fetch(`${base}share/${copy}`, { headers: { Range: 'bytes=0-0' } });
        return { status: response.status, range: response.headers.get('Content-Range') };
      }, id);
    // The share target copied the picture into the app's cache under an ID.
    const shareLog = (await phone.shell('logcat -d -s ShareTarget:*')).toString();
    const copies = [...shareLog.matchAll(/copyShare: copied ([\w-]+) \((\d+) bytes\)/g)];
    assert.equal(copies.length, 1, shareLog);
    const [, share, copied] = copies[0];
    assert.equal(Number(copied), sharedPicture.length);
    // The backend took the copy by its ID and deleted it once it had read it:
    // nothing else removes a copy before the app starts again, so a file sent
    // by its bytes would have left it there.
    assert.equal((await servedCopy(share)).status, 404);
    await phone.shell(`rm ${sharedPath}`);

    // Another app cannot have the app's own files shared out of it: the share
    // target reads a stream with the app's rights, so an address of the app's
    // own files is refused however it is written, and the user is told. The
    // file asked for is the test's own: a picture shared and then not sent,
    // whose copy stays in the app's cache.
    const fixtureName = `dirac-fixture-${Date.now()}.png`;
    const fixturePath = `/sdcard/Pictures/${fixtureName}`;
    await phone.push(png(40, [200, 60, 60]), fixturePath);
    await phone.shell(
      `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${fixturePath}`
    );
    const fixtureMedia = await eventually(async () => {
      const found = await phone.shell(
        `content query --uri content://media/external/images/media --projection _id --where "_display_name='${fixtureName}'"`
      );
      return /_id=(\d+)/.exec(found.toString())?.[1];
    });
    const fixtureUri = `content://media/external/images/media/${fixtureMedia}`;
    await phone.shell('logcat -c');
    await phone.shell(
      `am start -a android.intent.action.SEND -d ${fixtureUri} -t image/png --eu android.intent.extra.STREAM ${fixtureUri} --grant-read-uri-permission -p ${pkg}`
    );
    // The page copies a share's files before it offers the rooms; the picker
    // names how many there are, not what they are called.
    const fixturePicker = page.getByText('Share 1 file', { exact: true });
    await fixturePicker.waitFor(PATIENCE);
    const fixture = await eventually(
      async () =>
        /copyShare: copied ([\w-]+)/.exec(
          (await phone.shell('logcat -d -s ShareTarget:*')).toString()
        )?.[1],
      { timeout: PATIENCE.timeout, every: 500 }
    );
    await page.keyboard.press('Escape');
    await fixturePicker.waitFor({ timeout: 5000, state: 'hidden' }).catch(async () => {
      await phone.shell('input keyevent KEYCODE_BACK');
      await fixturePicker.waitFor({ ...PATIENCE, state: 'hidden' });
    });
    await phone.shell(`rm ${fixturePath}`);
    const cacheDir = await page.evaluate(() =>
      window.__TAURI_INTERNALS__.invoke('plugin:path|resolve_directory', { directory: 2 })
    );
    const ownStreams = [
      `content://${pkg}.fileprovider/my_cache_images/shares/${fixture}`,
      `content://0@${pkg}.fileprovider/my_cache_images/shares/${fixture}`,
      `file://${cacheDir}/shares/${fixture}`,
    ];
    const refusedNotice = page.getByTestId('share-refused');
    const refuseShare = async (stream, from = page, dismiss = 'button') => {
      const enqueued = await eventually(
        async () => {
          const log = (await phone.shell('logcat -d -s ShareTarget:*')).toString();
          return /enqueue share: .*refused=\d+/.test(log) && log;
        },
        { timeout: PATIENCE.timeout, every: 500 }
      );
      assert.match(enqueued, /items=0 refused=1/, stream);
      // The notice names the file, with the reason, instead of the room
      // picker: it was the share's only file.
      const notice = from.getByTestId('share-refused');
      await notice
        .getByTestId('share-refused-item')
        .getByText('The file doesn’t belong to the app that shared it.')
        .waitFor(PATIENCE)
        .catch(async (error) => {
          console.log(`share console: ${shareConsole.join(' | ')}`);
          throw error;
        });
      assert.equal(await notice.getByTestId('share-refused-item').count(), 1, stream);
      assert.equal(await from.getByText('Share 1 file', { exact: true }).count(), 0, stream);
      if (dismiss === 'back') {
        await from.waitForFunction(
          () => window.history.state?.__diracModalHistoryToken?.startsWith('share-refused:'),
          undefined,
          PATIENCE
        );
        // An interrupted touch at the edge must not dismiss the notice
        // before Android commits (or cancels) the system gesture.
        await from.evaluate(
          () =>
            new Promise((resolve) => {
              const edge = document.elementFromPoint(1, window.innerHeight / 2);
              edge?.dispatchEvent(new Event('touchstart', { bubbles: true, cancelable: true }));
              requestAnimationFrame(() => {
                edge?.dispatchEvent(new Event('touchcancel', { bubbles: true }));
                resolve(undefined);
              });
            })
        );
        assert.ok(await notice.isVisible(), 'touching the backdrop dismissed the notice early');
        const before = from.url();
        assert.ok(await inFront(), 'the share notice opened while the app was in the background');
        await back(from);
        await notice.waitFor({ ...PATIENCE, state: 'hidden' });
        await eventually(inFront, { timeout: 5000 }).catch(() => {
          throw new Error('Back from the refusal left the app');
        });
        assert.equal(from.url(), before);
      } else {
        await notice.getByRole('button', { name: 'OK' }).click();
        await notice.waitFor({ ...PATIENCE, state: 'hidden' });
      }
      const after = (await phone.shell('logcat -d -s ShareTarget:*')).toString();
      assert.doesNotMatch(after, /copyShare: copied/, stream);
    };
    coldRefusal = async () => {
      // The same on a cold start, where the refused share is the intent that
      // starts the app; this runs last, as it ends the page the suite drives.
      await phone.shell(`am force-stop ${pkg}`);
      await phone.shell('logcat -c');
      await phone.shell(
        `am start -a android.intent.action.SEND -t image/png --eu android.intent.extra.STREAM ${ownStreams[1]} -p ${pkg}`
      );
      const cold = await (await phone.webView({ pkg })).page();
      await refuseShare(ownStreams[1], cold);
      console.log('refused share on a cold start: told');
      if (pushGateway && pushCapture) await checkClosedAppPush(cold);
    };
    await showRoomList();
    // eslint-disable-next-line no-restricted-syntax
    for (const stream of ownStreams) {
      // eslint-disable-next-line no-await-in-loop
      await phone.shell('logcat -c');
      // eslint-disable-next-line no-await-in-loop
      await phone.shell(
        `am start -a android.intent.action.SEND -t image/png --eu android.intent.extra.STREAM ${stream} -p ${pkg}`
      );
      // eslint-disable-next-line no-await-in-loop
      await refuseShare(stream, page, stream === ownStreams[0] ? 'back' : 'button');
    }
    assert.equal(await refusedNotice.count(), 0);

    // A long video from the gallery goes to a room without the page holding
    // it: the share target copies it (a share may take up to 1 GB, which the
    // page could never have held), the page shows it from the copy the backend
    // serves a range at a time, and the copy stays on the device for the send.
    // It is larger than the largest answer the backend gives whole on Android,
    // so reading it whole through the page would be refused.
    const bigSize = 40 * 1024 * 1024;
    const bigName = `dirac-video-${Date.now()}.mp4`;
    const bigPath = `/sdcard/Movies/${bigName}`;
    await phone.shell(`dd if=/dev/zero of=${bigPath} bs=1048576 count=${bigSize / 1048576}`);
    await phone.shell(
      `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${bigPath}`
    );
    const bigId = await eventually(async () => {
      const found = await phone.shell(
        `content query --uri content://media/external/file --projection _id --where "_display_name='${bigName}'"`
      );
      return /_id=(\d+)/.exec(found.toString())?.[1];
    });
    const bigUri = `content://media/external/file/${bigId}`;
    await phone.shell('logcat -c');
    await phone.shell(
      `am start -a android.intent.action.SEND -d ${bigUri} -t video/mp4 --eu android.intent.extra.STREAM ${bigUri} --grant-read-uri-permission -p ${pkg}`
    );
    const bigLog = await eventually(
      async () => {
        const log = (await phone.shell('logcat -d -s ShareTarget:*')).toString();
        return /copyShare: (copied|refused)/.test(log) && log;
      },
      { timeout: 60_000, every: 500 }
    );
    const bigCopy = /copyShare: copied ([\w-]+) \((\d+) bytes\)/.exec(bigLog);
    assert.ok(bigCopy, bigLog);
    const [, bigShare, bigCopied] = bigCopy;
    assert.equal(Number(bigCopied), bigSize);
    await page.getByText('Share 1 file', { exact: true }).waitFor(PATIENCE);
    assert.equal(await refusedNotice.count(), 0);
    await page.getByText('Talk', { exact: true }).last().click();
    await page.getByText(bigName).first().waitFor(PATIENCE);
    // The copy is still there for the send, served a range at a time.
    const served = await servedCopy(bigShare);
    assert.deepEqual(served, { status: 206, range: `bytes 0-0/${bigSize}` });
    const bigWhole = await page.evaluate(async (copy) => {
      const base = window.__TAURI_INTERNALS__.convertFileSrc('', 'dirac-media');
      const response = await fetch(`${base}share/${copy}`);
      return { status: response.status, size: response.headers.get('Dirac-Size') };
    }, bigShare);
    assert.deepEqual(bigWhole, { status: 413, size: String(bigSize) });
    // Not sent here: the user takes it back off the composer.
    await page.getByRole('button', { name: 'Cancel Upload' }).first().click();
    await page
      .getByText(bigName)
      .first()
      .waitFor({ ...PATIENCE, state: 'hidden' });
    await phone.shell(`rm ${bigPath}`);

    // Text shared from another app, such as a link, lands in the composer of
    // the room picked for it, to be sent from there.
    const sharedText = `worth a read https://example.org/notes/${Date.now()}`;
    await phone.shell(
      `am start -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT '${sharedText}' -p ${pkg}`
    );
    await picker.waitFor(PATIENCE);
    await page.getByText('Talk', { exact: true }).last().click();
    await composer.getByText(sharedText).waitFor(PATIENCE);
    const editedText = `${sharedText} (edited)`;
    const sharedEvents = async (text) =>
      (await friend.latest(talk, 50)).filter(
        (e) => e.sender === me.userId && e.content?.body === text
      );
    await composer.press('Control+End');
    await page.keyboard.type(' (edited)');
    await composer.getByText(editedText, { exact: true }).waitFor(PATIENCE);
    assert.deepEqual(await sharedEvents(sharedText), []);
    await composer.press('Enter');
    const sentShare = await eventually(
      async () => {
        const events = await sharedEvents(editedText);
        return events.length > 0 && events;
      },
      { timeout: PATIENCE.timeout, every: 500 }
    );
    assert.equal(sentShare.length, 1);
    assert.equal(sentShare[0].content.msgtype, 'm.text');
    assert.deepEqual(await sharedEvents(sharedText), []);
    // Back to the room list.
    await page.getByRole('button', { name: 'Back' }).first().click();
    await row.waitFor(PATIENCE);

    await row.click();
    await timeline.getByText('morning from the other side').waitFor(PATIENCE);
    await friend.send(talk, 'still there?');
    await timeline.getByText('still there?').waitFor(PATIENCE);

    await page.locator('[data-editable-name="RoomInput"]').click();
    await page.keyboard.type('sent from the phone');
    await page.keyboard.press('Enter');
    const deadline = Date.now() + PATIENCE.timeout;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const latest = await friend.latest(talk);
      if (latest.some((e) => e.content?.body === 'sent from the phone' && e.sender === me.userId)) {
        break;
      }
      if (Date.now() > deadline) throw new Error('the message never reached the homeserver');
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 500);
      });
    }
    // The next send bounds the interval we inspect on the receiving account.
    assert.equal((await sharedEvents(editedText)).length, 1);
    assert.deepEqual(await sharedEvents(sharedText), []);
  }
  if (part === 'presence') {
    // From the room list the sign-in leaves: the room, and a message of the
    // phone's own, as the shares leave them in the whole suite.
    await row.click();
    await timeline.getByText('morning from the other side').waitFor(PATIENCE);
    await friend.send(talk, 'still there?');
    await timeline.getByText('still there?').waitFor(PATIENCE);

    await page.locator('[data-editable-name="RoomInput"]').click();
    await page.keyboard.type('sent from the phone');
    await page.keyboard.press('Enter');
    const deadline = Date.now() + PATIENCE.timeout;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const latest = await friend.latest(talk);
      if (latest.some((e) => e.content?.body === 'sent from the phone' && e.sender === me.userId)) {
        break;
      }
      if (Date.now() > deadline) throw new Error('the message never reached the homeserver');
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 500);
      });
    }
  }

  if (doing('presence')) {
    // The account is online for as long as the app is in front. In the
    // background it tells nothing and its sync says offline, so the homeserver
    // lets it go after its own timeout, as it did for Dirac 1.9, whose page
    // Android froze: Synapse within about a minute, Tuwunel at the next sync
    // request. Continuwuity keeps an account online for half an hour; there,
    // no change in the background shows in the last-active time, which every
    // change sets back to zero, and none reaches the other account's sync: the
    // last-active time is left out while Continuwuity holds the account as
    // currently active, as a read marker leaves it. Back in front, it is
    // online again.
    const presenceOf = async () => friend.get(`/presence/${encodeURIComponent(me.userId)}/status`);
    const presenceFilter = encodeURIComponent(
      JSON.stringify({ room: { rooms: [] }, presence: { senders: [me.userId] } })
    );
    const presenceSync = async (since) =>
      friend.get(
        `/sync?timeout=0&filter=${presenceFilter}${
          since ? `&since=${encodeURIComponent(since)}` : ''
        }`
      );
    const myPresence = async () => (await presenceOf()).presence;
    const isServer = async (name) => {
      try {
        return (await fetch(`${homeserver}/_${name}/server_version`)).ok;
      } catch {
        return false;
      }
    };
    const continuwuity = await isServer('continuwuity');
    const sample = async (ms) => {
      const seen = [];
      const until = Date.now() + ms;
      while (Date.now() < until) {
        // eslint-disable-next-line no-await-in-loop
        seen.push(await presenceOf());
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
          setTimeout(resolve, 5_000);
        });
      }
      return seen;
    };
    await eventually(async () => (await myPresence()) === 'online', PATIENCE);
    // Longer than Synapse keeps a device it does not hear from.
    const front = await sample(70_000);
    console.log(`  presence in front, every 5 s: ${front.map((p) => p.presence).join(' ')}`);
    assert.ok(
      front.every((p) => p.presence === 'online'),
      `offline in front: ${front.map((p) => p.presence).join(' ')}`
    );
    await phone.shell('input keyevent KEYCODE_HOME');
    const AWAY = 100_000;
    // What reaches the other account from a few seconds into the background,
    // once anything the app sent just before has landed.
    const awaySince = continuwuity
      ? new Promise((resolve) => {
          setTimeout(resolve, 5_000);
        }).then(async () => (await presenceSync()).next_batch)
      : undefined;
    const away = await sample(AWAY);
    console.log(
      `  presence in the background, every 5 s: ${away
        .map((p) =>
          p.last_active_ago === undefined
            ? `${p.presence}/active`
            : `${p.presence}/${Math.round(p.last_active_ago / 1000)}s`
        )
        .join(' ')}`
    );
    const last = away[away.length - 1];
    if (continuwuity) {
      const told = ((await presenceSync(await awaySince)).presence?.events ?? []).filter(
        (event) => event.sender === me.userId
      );
      assert.deepEqual(told, [], `told in the background: ${JSON.stringify(told)}`);
      if (last.last_active_ago !== undefined || !last.currently_active) {
        assert.ok(
          last.last_active_ago >= AWAY - 15_000,
          `told in the background: ${JSON.stringify(last)}`
        );
      }
    } else {
      assert.equal(last.presence, 'offline', `online after the timeout: ${JSON.stringify(last)}`);
    }
    // Gone offline, it stays so: nothing tells it online again behind the
    // homeserver's back.
    const firstOffline = away.findIndex((p) => p.presence === 'offline');
    if (firstOffline >= 0) {
      assert.ok(
        away.slice(firstOffline).every((p) => p.presence === 'offline'),
        `online again in the background: ${away.map((p) => p.presence).join(' ')}`
      );
    }
    await phone.shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
    await eventually(async () => (await myPresence()) === 'online', PATIENCE);
    await timeline.getByText('sent from the phone').waitFor(PATIENCE);

    // In the member list, the user of the app and a friend who just wrote,
    // with a client that tells no presence, are both listed as here.
    await friend.send(talk, 'here I am');
    await timeline.getByText('here I am').waitFor(PATIENCE);
    // In the menu only where the name would keep too little.
    const inHeader = page.getByRole('button', { name: 'Members', exact: true });
    if ((await inHeader.count()) > 0) await inHeader.first().click(PATIENCE);
    else {
      await page.getByRole('button', { name: 'More options', exact: true }).first().click(PATIENCE);
      await page.getByTestId('room-menu-members').click(PATIENCE);
    }
    const members = page.getByTestId('members-drawer');
    await members.locator('[data-user-id]').first().waitFor(PATIENCE);
    await checkListedAsHere(() => page.evaluate(readMemberSections), [me.userId, friend.userId]);
    await shot('5-members');
    await back();
    await members.waitFor({ ...PATIENCE, state: 'detached' });
  }

  if (doing('mediarest')) {
    if (part === 'mediarest') {
      // From the room list the sign-in leaves: the room, as the member list
      // leaves it in the whole suite.
      await row.click();
      await timeline.getByText('morning from the other side').waitFor(PATIENCE);
    }
    // Notifications: the app shows them itself, natively, also while its page
    // is frozen in the background (the permission was given at sign-in).
    const notificationRecords = async () =>
      (await phone.shell('dumpsys notification --noredact'))
        .toString()
        .split(/\n(?=\s*NotificationRecord\()/)
        .filter((record) => record.includes(`pkg=${pkg}`));
    const roomTag = `room|${me.userId}|${talk}`;
    const roomNotification = async () =>
      (await notificationRecords()).find((record) => record.includes(`tag=${roomTag}`));
    // A mention notifies in any room, whatever its level.
    const mentionMe = (text) =>
      friend.sendEvent(talk, 'm.room.message', {
        msgtype: 'm.text',
        body: `${me.userId} ${text}`,
        'm.mentions': { user_ids: [me.userId] },
      });
    // Pictures of one color each, which the shade has to draw.
    /** @type {[number, number, number]} */
    const friendColor = [235, 190, 18];
    /** @type {[number, number, number]} */
    const talkColor = [191, 55, 231];
    const [friendPicture, talkPicture] = await Promise.all(
      [friendColor, talkColor].map((color) => friend.upload(png(96, color)))
    );
    const friendMember = await friend.get(
      `/rooms/${encodeURIComponent(talk)}/state/m.room.member/${encodeURIComponent(friend.userId)}`
    );
    await friend.setState(talk, 'm.room.member', friend.userId, {
      ...friendMember,
      avatar_url: friendPicture,
    });
    await me.setState(talk, 'm.room.avatar', '', { url: talkPicture });
    // Nothing for the room the user has in front of them. (After the
    // presence steps: reading the room is the user's own activity, which
    // Tuwunel counts for minutes.)
    await showRoomList();
    await row.click();
    await mentionMe('seen right here');
    await page.getByTestId('timeline').getByText('seen right here').waitFor(PATIENCE);
    await new Promise((resolve) => {
      setTimeout(resolve, 3_000);
    });
    assert.equal(await roomNotification(), undefined, 'a notification for the room in front');
    await showRoomList();
    // In the background: one notification for the room, in the channel for
    // mentions, with the message, private on the lock screen.
    await back();
    await eventually(async () => !(await inFront()), { timeout: 5_000 });
    await mentionMe('lunch at noon?');
    const posted = await eventually(roomNotification, { timeout: 25_000 });
    assert.match(posted, /channel=messages_mentions/);
    assert.match(posted, /lunch at noon\?/);
    assert.match(posted, /vis=PRIVATE/);
    // A second message joins the room's notification.
    const second = await mentionMe('or at one?');
    const both = await eventually(
      async () => {
        const record = await roomNotification();
        return /or at one\?/.test(record ?? '') && record;
      },
      { timeout: 25_000 }
    );
    assert.match(both, /lunch at noon\?/);
    // Android lists a notification twice for the moment it is updated.
    assert.equal(
      new Set(
        (await notificationRecords())
          .map((record) => /id=\d+ tag=room\|\S+/.exec(record)?.[0])
          .filter(Boolean)
      ).size,
      1,
      'more than one notification for one room'
    );
    console.log(`notification: ${scrub(both.split('\n').slice(0, 3).join(' ').trim())}`);
    const screen = {
      serial: phone.serial(),
      save: shots
        ? (image) => writeFileSync(`${shots}/notification-pictures.png`, image)
        : undefined,
    };
    await pictureDrawn(screen, 'or at one?', talkColor);
    await pictureDrawn(screen, 'or at one?', friendColor, { expand: true });
    console.log("notification: Android draws the room's picture and the sender's");
    // Read on another device of the account, it goes.
    await reopen();
    await row.waitFor(PATIENCE);
    await new Promise((resolve) => {
      setTimeout(resolve, 3_000);
    });
    assert.ok(await roomNotification(), 'opening the app took the notification down');
    await me.post(
      `/rooms/${encodeURIComponent(talk)}/receipt/m.read/${encodeURIComponent(second)}`,
      {}
    );
    await eventually(async () => (await roomNotification()) === undefined, { timeout: 30_000 });
    // In "Never, even for profiles" the backend fetches neither picture for a
    // notification: it has initials, also for what was said before it was
    // chosen, whose picture stands there already.
    await back();
    await eventually(async () => !(await inFront()), { timeout: 5_000 });
    await mentionMe('with a face');
    await pictureDrawn(screen, 'with a face', friendColor, { expand: true });
    await reopen();
    await row.waitFor(PATIENCE);
    const chooseLoading = (chosen) =>
      page.evaluate((next) => {
        const { mediaAutoLoadProfiles: past, ...rest } = JSON.parse(
          localStorage.getItem('settings') ?? '{}'
        );
        localStorage.setItem('settings', JSON.stringify({ ...rest, ...next }));
        window.dispatchEvent(new StorageEvent('storage', { key: 'settings' }));
        return rest.mediaAutoLoad ?? 'always';
      }, chosen);
    const loadedBefore = await chooseLoading({
      mediaAutoLoad: 'never',
      mediaAutoLoadProfiles: false,
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 1_000);
    });
    await back();
    await eventually(async () => !(await inFront()), { timeout: 5_000 });
    const plain = await mentionMe('without a face');
    await eventually(async () => /without a face/.test((await roomNotification()) ?? ''), {
      timeout: 25_000,
    });
    // Longer than a picture may take to come.
    await new Promise((resolve) => {
      setTimeout(resolve, 9_000);
    });
    for (const color of [talkColor, friendColor]) {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(
        pictureDrawn({ ...screen, save: undefined }, 'without a face', color, {
          expand: true,
          timeout: 5_000,
        }),
        /pixels of rgb/,
        'a picture in a notification without any'
      );
    }
    console.log('notification: no picture is fetched where the user wants none');
    await reopen();
    await row.waitFor(PATIENCE);
    await chooseLoading({ mediaAutoLoad: loadedBefore });
    await me.post(
      `/rooms/${encodeURIComponent(talk)}/receipt/m.read/${encodeURIComponent(plain)}`,
      {}
    );
    await eventually(async () => (await roomNotification()) === undefined, { timeout: 30_000 });
    // Only now: an event of the account's own reads the room as well.
    await friend.setState(talk, 'm.room.member', friend.userId, friendMember);
    await me.setState(talk, 'm.room.avatar', '', {});
    /** Taps the notification that says `text`, which brings the app in front. */
    const tapInShade = async (text) => {
      await phone.shell('cmd statusbar expand-notifications');
      await eventually(
        async () => {
          await phone.shell('uiautomator dump /sdcard/dirac-ui.xml');
          const node = (await phone.shell('cat /sdcard/dirac-ui.xml'))
            .toString()
            .split('<node ')
            .find((n) => / text="([^"]*)"/.exec(n)?.[1].includes(text));
          const bounds = node && /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
          if (!bounds) return false;
          const [x1, y1, x2, y2] = bounds.slice(1).map(Number);
          await phone.shell(`input tap ${Math.round((x1 + x2) / 2)} ${Math.round((y1 + y2) / 2)}`);
          return true;
        },
        { timeout: 20_000, every: 1_000 }
      );
      await eventually(inFront, { timeout: 15_000 });
    };
    // A tap in the shade opens the app at the room, at the message.
    await back();
    await eventually(async () => !(await inFront()), { timeout: 5_000 });
    const tapped = await mentionMe('tap to open');
    await eventually(async () => /tap to open/.test((await roomNotification()) ?? ''), {
      timeout: 25_000,
    });
    await tapInShade('tap to open');
    await eventually(
      () =>
        page.evaluate(
          ([room, event]) => {
            const at = decodeURIComponent(window.location.hash);
            return at.includes(room) && at.includes(event);
          },
          [talk, tapped]
        ),
      { timeout: 30_000 }
    );
    await page.getByTestId('timeline').getByText('tap to open').waitFor(PATIENCE);
    console.log('notification tap: opened the room at the message');

    // A call rings through Android while the app is away: on the channel for
    // calls, once, until the app is in front, where the card is. It is told
    // again when the user leaves meanwhile, and goes when the caller hangs up.
    const chat = await me.createRoom({
      preset: 'trusted_private_chat',
      is_direct: true,
      invite: [friend.userId],
    });
    await friend.join(chat);
    const directs = await me.getAccountData('m.direct').catch(() => ({}));
    await me.setAccountData('m.direct', { ...directs, [friend.userId]: [chat] });
    await showRoomList();
    await page.locator(`[data-room-id="${chat}"]`).waitFor(PATIENCE);
    const setCall = (value) =>
      friend.setState(chat, MEMBER, `_${friend.userId}_${friend.deviceId}_m.call`, value);
    const callMe = async () => {
      const { event_id: membership } = await setCall({
        application: 'm.call',
        call_id: '',
        scope: 'm.room',
        device_id: friend.deviceId,
        membershipID: `${friend.userId}:${friend.deviceId}`,
        created_ts: Date.now(),
        expires: 14_400_000,
        focus_active: { type: 'livekit', focus_selection: 'multi_sfu' },
        foci_preferred: [],
      });
      await friend.sendEvent(chat, 'org.matrix.msc4075.rtc.notification', {
        'm.mentions': { user_ids: [], room: true },
        notification_type: 'ring',
        'm.relates_to': { rel_type: 'm.reference', event_id: membership },
        sender_ts: Date.now(),
        lifetime: 90_000,
      });
    };
    const rings = async () =>
      (await notificationRecords()).filter((record) => record.includes(`tag=call|${me.userId}|`));
    const quiet = async () => (await rings()).length === 0;
    const leave = async () => {
      await phone.shell('input keyevent KEYCODE_HOME');
      await eventually(async () => !(await inFront()), { timeout: 5_000 });
    };
    const card = page.getByTestId('incoming-calls');
    await leave();
    await callMe();
    const [ringing] = await eventually(
      async () => {
        const all = await rings();
        return all.length > 0 && all;
      },
      { timeout: 25_000 }
    );
    assert.match(ringing, /channel=calls/);
    assert.match(ringing, /Incoming call/);
    assert.match(ringing, /category=call/);
    await reopen();
    await card.waitFor(PATIENCE);
    await eventually(quiet, { timeout: 10_000 });
    await leave();
    await eventually(async () => !(await quiet()), { timeout: 10_000 });
    await setCall({});
    await eventually(quiet, { timeout: 20_000 });
    await reopen();
    await card.waitFor({ state: 'detached', ...PATIENCE });
    // A tap opens the chat, with the card over it.
    await leave();
    await callMe();
    await eventually(async () => !(await quiet()), { timeout: 25_000 });
    await tapInShade('Incoming call');
    await card.waitFor(PATIENCE);
    await eventually(
      () => page.evaluate((room) => decodeURIComponent(window.location.hash).includes(room), chat),
      { timeout: 30_000 }
    );
    await eventually(quiet, { timeout: 10_000 });
    await setCall({});
    await card.waitFor({ state: 'detached', ...PATIENCE });
    console.log('call: rang through Android while away, and by its card in front');
    await showRoomList();
    await row.click();
    await page.getByTestId('timeline').getByText('tap to open').waitFor(PATIENCE);

    // A picture, through the backend's media scheme, which answers ranges.
    const sunsetPng = png(64, [200, 80, 40]);
    const picture = await friend.upload(sunsetPng);
    await friend.sendEvent(talk, 'm.room.message', {
      msgtype: 'm.image',
      body: 'sunset.png',
      url: picture,
      info: { w: 64, h: 64, mimetype: 'image/png', size: 200 },
    });
    await page.waitForFunction(
      () => {
        const img = document.querySelector('[data-testid="timeline"] img[alt="sunset.png"]');
        return img && img.complete && img.naturalWidth > 0;
      },
      null,
      PATIENCE
    );
    const base = await page.evaluate(() =>
      window.__TAURI_INTERNALS__.convertFileSrc('', 'dirac-media')
    );
    assert.equal(base, 'http://dirac-media.localhost/');
    const ranged = await page.evaluate(
      async ([media, account, mxc]) => {
        const [, server, id] = mxc.match(/^mxc:\/\/([^/]+)\/(.+)$/);
        const response = await fetch(
          `${media}${encodeURIComponent(account)}/download/${server}/${id}`,
          { headers: { Range: 'bytes=0-7' } }
        );
        return { status: response.status, length: (await response.arrayBuffer()).byteLength };
      },
      [base, me.userId, picture]
    );
    assert.deepEqual(ranged, { status: 206, length: 8 });

    // A video streams from the scheme itself.
    if (clip) {
      const video = await friend.upload(clip, 'video/webm');
      await friend.sendEvent(talk, 'm.room.message', {
        msgtype: 'm.video',
        body: 'pattern.webm',
        url: video,
        info: { mimetype: 'video/webm', size: clip.length, w: 64, h: 64 },
      });
      const played = await page.waitForFunction(
        () => {
          const rows = Array.from(
            document.querySelectorAll('[data-testid="timeline"] [data-item-id]')
          );
          const item = rows.filter((r) => r.innerText.includes('pattern.webm')).pop();
          const player = item?.querySelector('video');
          if (item && !player) {
            Array.from(item.querySelectorAll('button'))
              .find((button) => button.innerText.trim() === 'Watch')
              ?.click();
          }
          return player && player.readyState >= 1 ? player.currentSrc || player.src : null;
        },
        null,
        PATIENCE
      );
      const src = await played.jsonValue();
      assert.ok(src.startsWith(base), `played from ${src}`);
    }

    // Sound larger than one range answer plays, and plays to its end from a
    // seek past what the first answer carried: the scheme answers `bytes=0-`
    // with the first 4 MiB only, and the player asks on for the rest.
    if (longSound) {
      const MAX_RANGE = 4 * 1024 * 1024;
      assert.ok(longSound.length > 2 * MAX_RANGE, `the long sound is ${longSound.length} bytes`);
      const sound = await friend.upload(longSound, 'audio/wav');
      await friend.sendEvent(talk, 'm.room.message', {
        msgtype: 'm.audio',
        body: 'noise.wav',
        url: sound,
        info: { mimetype: 'audio/wav', size: longSound.length, duration: 60_000 },
      });
      const open = await page.evaluate(
        async ([media, account, mxc]) => {
          const [, server, id] = mxc.match(/^mxc:\/\/([^/]+)\/(.+)$/);
          // The backend answers within 8 s on Android: until it has the file,
          // a 503 says when to ask again.
          let waited = 0;
          const ask = async () => {
            const response = await fetch(
              `${media}${encodeURIComponent(account)}/download/${server}/${id}`,
              { headers: { Range: 'bytes=0-' } }
            );
            if (response.status !== 503 || !response.headers.get('Retry-After')) return response;
            waited += 1;
            await new Promise((resolve) => {
              setTimeout(resolve, 1000);
            });
            return ask();
          };
          const response = await ask();
          const opened = {
            status: response.status,
            range: response.headers.get('Content-Range'),
            length: (await response.arrayBuffer()).byteLength,
            waited,
          };
          // A range from the middle comes back as exactly those bytes. Android's
          // webview skips to a range's first byte in the answer it is given;
          // wry keeps that skip off the body. Without wry's part, the skip
          // would run past the end of the 100 bytes and the fetch would fail.
          let middle;
          try {
            const answer = await fetch(
              `${media}${encodeURIComponent(account)}/download/${server}/${id}`,
              { headers: { Range: 'bytes=5000000-5000099' } }
            );
            middle = {
              status: answer.status,
              range: answer.headers.get('Content-Range'),
              bytes: Array.from(new Uint8Array(await answer.arrayBuffer())),
            };
          } catch (error) {
            middle = { error: String(error) };
          }
          return { ...opened, middle };
        },
        [base, me.userId, sound]
      );
      console.log(`the long sound was asked for again ${open.waited} times`);
      delete open.waited;
      const { middle } = open;
      delete open.middle;
      assert.equal(middle.status, 206, scrub(JSON.stringify(middle)).slice(0, 300));
      assert.equal(middle.range, `bytes 5000000-5000099/${longSound.length}`);
      assert.deepEqual(middle.bytes, Array.from(longSound.subarray(5_000_000, 5_000_100)));

      // Every other way of writing a range: the right bytes, or a clean
      // failure (a refused fetch or a 416), never other bytes or a wrong
      // length. The webview reads a Range more leniently than wry does.
      const len = longSound.length;
      const shapes = await page.evaluate(
        async ([media, account, mxc, size, max]) => {
          const [, server, id] = mxc.match(/^mxc:\/\/([^/]+)\/(.+)$/);
          const src = `${media}${encodeURIComponent(account)}/download/${server}/${id}`;
          const ask = async (range, method = 'GET') => {
            try {
              const answer = await fetch(src, {
                method,
                headers: range === undefined ? {} : { Range: range },
              });
              const bytes = new Uint8Array(await answer.arrayBuffer());
              return {
                status: answer.status,
                range: answer.headers.get('Content-Range'),
                length: answer.headers.get('Content-Length'),
                size: bytes.length,
                head: Array.from(bytes.subarray(0, 16)),
                tail: Array.from(bytes.subarray(Math.max(0, bytes.length - 16))),
              };
            } catch (error) {
              return { failed: String(error) };
            }
          };
          const out = {};
          for (const range of [
            'bytes= 100-199',
            'bytes=100 - 199',
            'Bytes=100-199',
            'bytes=100-199,300-399',
            `bytes=${size}-`,
            `bytes=${size + 10}-${size + 20}`,
          ]) {
            // eslint-disable-next-line no-await-in-loop
            out[range] = await ask(range);
          }
          out.suffix = await ask('bytes=-100');
          out.longSuffix = await ask(`bytes=-${max + 5}`);
          out.head = await ask('bytes=5000000-5000099', 'HEAD');
          out.wholeHead = await ask(undefined, 'HEAD');
          return out;
        },
        [base, me.userId, sound, len, MAX_RANGE]
      );
      console.log(
        `range shapes: ${JSON.stringify(shapes, (k, v) =>
          k === 'head' || k === 'tail' ? undefined : v
        )}`
      );
      const slice = (from, to) => ({
        head: Array.from(longSound.subarray(from, Math.min(to, from + 16))),
        tail: Array.from(longSound.subarray(Math.max(from, to - 16), to)),
      });
      for (const range of [
        'bytes= 100-199',
        'bytes=100 - 199',
        'Bytes=100-199',
        'bytes=100-199,300-399',
        `bytes=${len}-`,
        `bytes=${len + 10}-${len + 20}`,
      ]) {
        const got = shapes[range];
        const clean = got.failed !== undefined || (got.status === 416 && got.size === 0);
        assert.ok(clean, `${range}: ${JSON.stringify(got)}`);
      }
      const { suffix, longSuffix, head, wholeHead } = shapes;
      assert.equal(suffix.status, 206, JSON.stringify(suffix));
      assert.equal(suffix.range, `bytes ${len - 100}-${len - 1}/${len}`);
      assert.equal(suffix.size, 100);
      assert.deepEqual({ head: suffix.head, tail: suffix.tail }, slice(len - 100, len));
      const from = len - MAX_RANGE - 5;
      assert.equal(longSuffix.status, 206, JSON.stringify(longSuffix));
      assert.equal(longSuffix.range, `bytes ${from}-${from + MAX_RANGE - 1}/${len}`);
      assert.equal(longSuffix.size, MAX_RANGE);
      assert.deepEqual(
        { head: longSuffix.head, tail: longSuffix.tail },
        slice(from, from + MAX_RANGE)
      );
      assert.equal(head.status, 206, JSON.stringify(head));
      assert.equal(head.range, `bytes 5000000-5000099/${len}`);
      // The backend keeps a ranged HEAD's body on Android, where wry skips to
      // the range's start, and this webview hands that body to the page: it
      // is the requested bytes, never others.
      assert.equal(head.size, 100, JSON.stringify(head));
      assert.deepEqual({ head: head.head, tail: head.tail }, slice(5000000, 5000100));
      assert.ok(head.length === null || head.length === '100', JSON.stringify(head));
      assert.equal(wholeHead.status, 200, JSON.stringify(wholeHead));
      assert.equal(wholeHead.size, 0);
      assert.deepEqual(open, {
        status: 206,
        range: `bytes 0-${MAX_RANGE - 1}/${longSound.length}`,
        length: MAX_RANGE,
      });
      await page.waitForFunction(
        () => {
          const rows = Array.from(
            document.querySelectorAll('[data-testid="timeline"] [data-item-id]')
          );
          const item = rows.filter((r) => r.innerText.includes('noise.wav')).pop();
          const player = item?.querySelector('audio');
          if (item && !player?.currentSrc) {
            Array.from(item.querySelectorAll('button'))
              .find((button) => button.innerText.trim() === 'Play')
              ?.click();
          }
          return player && player.readyState >= 1;
        },
        null,
        PATIENCE
      );
      const watched = await page.evaluate(async () => {
        const rows = Array.from(
          document.querySelectorAll('[data-testid="timeline"] [data-item-id]')
        );
        const player = rows
          .filter((r) => r.innerText.includes('noise.wav'))
          .pop()
          .querySelector('audio');
        player.muted = true;
        const until = (event, test = () => true) =>
          new Promise((resolve) => {
            const listening = new AbortController();
            const done = (value) => {
              listening.abort();
              resolve(value);
            };
            const { signal } = listening;
            player.addEventListener(event, () => test() && done(event), { signal });
            player.addEventListener(
              'error',
              () => done(`error ${player.error?.code} at ${player.currentTime}`),
              { signal }
            );
            setTimeout(() => done(`stuck at ${player.currentTime}`), 60_000);
          });
        const started = until('timeupdate', () => player.currentTime > 0.3);
        await player.play();
        const playing = await started;
        // Near the end, far past the first answer.
        const ended = until('ended');
        player.currentTime = player.duration - 1;
        const outcome = playing === 'timeupdate' ? await ended : playing;
        // Back into the middle, which needs a range that starts there.
        const seeked = until('seeked');
        player.currentTime = player.duration / 2;
        return {
          outcome,
          seeked: await seeked,
          src: player.currentSrc,
          duration: Math.round(player.duration),
        };
      });
      assert.equal(watched.outcome, 'ended');
      assert.equal(watched.seeked, 'seeked', 'the long sound did not seek');
      assert.ok(watched.src.startsWith(base), `played from ${watched.src}`);
      assert.equal(watched.duration, 60);
    }
    await shot('2-room');

    // A file larger than one part of the hand-over reaches the backend in
    // parts and arrives whole. The page's file input is put in the document
    // when the page clicks it, instead of opening the system's picker, so
    // that the suite can give it the file.
    await page.evaluate(() => {
      const { click } = HTMLInputElement.prototype;
      HTMLInputElement.prototype.click = function pick() {
        if (this.type === 'file' && !this.isConnected) {
          this.setAttribute('data-test-picker', '');
          document.body.appendChild(this);
          return undefined;
        }
        return click.call(this);
      };
    });
    /** Picks a file in the composer, sends it, and checks what arrived. */
    const sendFile = async (name, buffer) => {
      await page.locator('button[aria-label="Attach"]').click();
      // On a phone the button opens a sheet first.
      await page.getByText('Files', { exact: true }).click(PATIENCE);
      await page
        .locator('input[data-test-picker]')
        .last()
        .setInputFiles({ name, mimeType: 'text/plain', buffer });
      await page.getByText(name).first().waitFor(PATIENCE);
      await page.locator('[data-editable-name="RoomInput"]').click();
      await page.keyboard.press('Enter');
      const until = Date.now() + PATIENCE.timeout;
      let sent;
      while (!sent) {
        if (Date.now() > until) throw new Error(`${name} never reached the homeserver`);
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
          setTimeout(resolve, 500);
        });
        // eslint-disable-next-line no-await-in-loop
        sent = (await friend.latest(talk)).find(
          (e) => e.content?.msgtype === 'm.file' && e.content.body === name
        );
      }
      const [, fileServer, fileId] = sent.content.url.match(/^mxc:\/\/([^/]+)\/(.+)$/);
      const stored = await friend.download(fileServer, fileId);
      assert.equal(stored.length, buffer.length, `${name} arrived at another size`);
      assert.ok(stored === buffer.toString(), `${name} arrived changed`);
    };
    const notes = Buffer.from(
      'notes taken on the phone, line after line\n'.repeat(Math.ceil((9 * 1024 * 1024 + 123) / 42))
    );
    await sendFile('phone-notes.txt', notes);
    // An empty file goes too; Synapse refuses an upload without a length.
    await sendFile('empty-note.txt', Buffer.alloc(0));
    await shot('3-file-sent');

    // Saving: the backend downloads the file and writes it to the place the
    // system's Save picker, which it opens, returns. The bytes never pass
    // through the page or the Java heap.
    const notesBefore = await onDevice('phone-notes');
    await clickDownload('phone-notes.txt');
    await pressSystemButton(/^save$/i, PATIENCE);
    await downloadSays(/^Downloaded phone-notes/);
    const notesSaved = await savedOnDevice('phone-notes', notes.length, notesBefore, PATIENCE);
    assert.equal(notesSaved.hash, sha256(notes), notesSaved.path);
    // Backing out of the picker saves nothing.
    await clickDownload('phone-notes.txt');
    await pressSystemButton(/^save$/i, { ...PATIENCE, press: false });
    await phone.shell('input keyevent 4');
    await downloadSays(/^Canceled phone-notes/);
    await savedOnDevice('phone-notes', notes.length, notesBefore, { timeout: 0 });

    /**
     * Loads the room list afresh, which closes whatever is open. A plain
     * reload would keep the open room, and on a phone the room covers the
     * list and the sidebar.
     */
    const toRoomList = async () => {
      await page.evaluate(() => {
        window.location.hash = '#/home/';
      });
      await page.reload();
      await page.locator(`[data-room-id="${talk}"]`).waitFor(PATIENCE);
    };

    // The picture viewer saves the whole picture it shows, through the
    // picker.
    const sunsetBefore = await onDevice('sunset');
    await page.locator('[data-testid="timeline"] img[alt="sunset.png"]').last().click(PATIENCE);
    await page
      .locator('button[aria-label="Download image"]')
      .or(page.getByRole('button', { name: 'Download', exact: true }))
      .first()
      .click(PATIENCE);
    await pressSystemButton(/^save$/i, PATIENCE);
    const sunsetSaved = await savedOnDevice('sunset', sunsetPng.length, sunsetBefore, PATIENCE);
    assert.equal(sunsetSaved.hash, sha256(sunsetPng), sunsetSaved.path);
    await toRoomList();

    // Recovery is set up, and its key saved with the dialog's Download
    // button.
    await page.locator('[data-testid="recovery-tab"][data-need="setup"]').click(PATIENCE);
    const setup = page.getByTestId('recovery-dialog');
    await setup.getByRole('button', { name: 'Continue' }).click(PATIENCE);
    await setup.getByTestId('recovery-key').waitFor(PATIENCE);
    const keyBefore = await onDevice('recovery-key');
    // The dialog goes on only once the key is kept: not at first, and not
    // when the picker is closed without saving.
    const keyDone = setup.getByRole('button', { name: 'I Have Saved It' });
    assert.equal(await keyDone.isDisabled(), true, 'the dialog can go on with no copy of the key');
    await setup.getByRole('button', { name: 'Download', exact: true }).click(PATIENCE);
    await pressSystemButton(/^save$/i, { ...PATIENCE, press: false });
    await phone.shell('input keyevent 4');
    assert.match(
      await setup.getByTestId('recovery-key-notice').innerText(PATIENCE),
      /not saved: the Save dialog was closed/
    );
    assert.equal(await keyDone.isDisabled(), true, 'the dialog can go on after the picker closed');
    // Shown, the key can be written down: that lets the dialog go on too.
    await setup.getByText('Show', { exact: true }).click(PATIENCE);
    const recoveryKey = (await setup.getByTestId('recovery-key').innerText()).trim();
    secretMatches(recoveryKey, /^[A-Za-z0-9]{4}( [A-Za-z0-9]{4})+$/, 'the key shown');
    assert.equal(
      await keyDone.isDisabled(),
      false,
      'the dialog cannot go on after the key was shown'
    );
    await setup.getByRole('button', { name: 'Download', exact: true }).click(PATIENCE);
    await pressSystemButton(/^save$/i, PATIENCE);
    const keySaved = await savedOnDevice('recovery-key', recoveryKey.length, keyBefore, PATIENCE);
    sameSecret(await readOnDevice(keySaved.path), recoveryKey, 'the saved key');
    await setup.getByRole('button', { name: 'I Have Saved It' }).click(PATIENCE);
    await setup.waitFor({ state: 'detached', ...PATIENCE });

    // The room keys are exported to a file with a passphrase.
    await openSettings(page, 'Devices & Encryption', PATIENCE);
    const backup = await exportKeys(page, 'a passphrase for the file', PATIENCE);
    const keysBefore = await onDevice('dirac-keys');
    await backup.getByRole('button', { name: 'Export', exact: true }).click(PATIENCE);
    await pressSystemButton(/^save$/i, PATIENCE);
    const keysSaved = await savedOnDevice('dirac-keys', null, keysBefore, PATIENCE);
    assert.match(await readOnDevice(keysSaved.path), /^-----BEGIN MEGOLM SESSION DATA-----/);
    await toRoomList();

    // Settings > Notifications on Android: what Android allows, the switches,
    // and a test notification, which Android shows.
    await openSettings(page, 'Notifications', PATIENCE);
    await settingRow(page, 'notifyHere').getByRole('switch', { checked: true }).waitFor(PATIENCE);
    await settingRow(page, 'notifyContent').waitFor(PATIENCE);
    await shot('5-settings-notifications');
    await settingRow(page, 'notifyTest').getByRole('button').click(PATIENCE);
    await eventually(
      async () => (await notificationRecords()).some((record) => record.includes('tag=test')),
      { timeout: 15_000 }
    );
    await toRoomList();

    // The cache cleared from the Storage page: the backend drops its caches in
    // the app's process and syncs again on the same device, while the page
    // shows the splash over what it had open, and is not reloaded. The room
    // list comes back, and its room opens on its history.
    const devices = async () =>
      (await me.get('/devices')).devices.map((entry) => entry.device_id).sort();
    const devicesBeforeClear = await devices();
    await openSettings(page, 'Storage', PATIENCE);
    await page.evaluate('window.diracKept = true');
    const cache = settingRow(page, 'clearCache');
    const covered = page.getByTestId('client-restarting');
    const covers = covered.waitFor({ state: 'attached', ...PATIENCE });
    await cache.getByRole('button', { name: 'Clear cache and reload' }).click(PATIENCE);
    await covers;
    // Done once the account runs again: no splash, no error, no reload, and
    // the settings where they were.
    await covered.waitFor({ state: 'detached', ...PATIENCE });
    await cache.waitFor(PATIENCE);
    assert.equal(await cache.getByRole('alert').count(), 0, 'the clear failed');
    assert.equal(await page.evaluate('window.diracKept'), true, 'the page reloaded');
    await toRoomList();
    await page.locator(`[data-room-id="${talk}"]`).waitFor(PATIENCE);
    // The app updates through its store or its own download: the web client's
    // update tile never shows on its rail.
    assert.equal(await page.getByTestId('update-tab').count(), 0, 'the web update tile shows');
    assert.deepEqual(await devices(), devicesBeforeClear, 'the devices after the clear');
    await page
      .locator(`[data-room-id="${talk}"]`)
      .getByText('Talk', { exact: true })
      .click(PATIENCE);
    await page.getByTestId('timeline').getByText('phone-notes.txt').first().waitFor(PATIENCE);

    // The preview and original have different bytes. Serve the original over
    // plain HTTP on a separate origin without CORS, so the user's Save has the
    // backend fetch it after the system picker, as v1.9.3 did.
    // Give each run its own name. Android's picker limits copies of one name.
    const linkedName = `dirac-fixture-linked-${Date.now()}`;
    const linkedPath = `/${linkedName}.png`;
    const linkedBytes = png(48, [40, 160, 90]);
    const linkedCover = `data:image/png;base64,${png(16, [40, 160, 90]).toString('base64')}`;
    const linkedPicture = createServer((request, response) => {
      if (request.method !== 'GET' || request.url !== linkedPath) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': linkedBytes.length,
      });
      response.end(linkedBytes);
    });
    await new Promise((resolve, reject) => {
      linkedPicture.once('error', reject);
      linkedPicture.listen(0, '127.0.0.1', () => resolve(undefined));
    });
    const linkedAddress = linkedPicture.address();
    assert.ok(linkedAddress && typeof linkedAddress !== 'string');
    const linkedPort = `tcp:${linkedAddress.port}`;
    stopLinkedPicture = () => {
      linkedPicture.close();
      linkedPicture.closeAllConnections();
      spawnSync('adb', ['-s', phone.serial(), 'reverse', '--remove', linkedPort], {
        timeout: 5000,
      });
    };
    execFileSync('adb', ['-s', phone.serial(), 'reverse', linkedPort, linkedPort]);
    const linkedOriginal = `http://127.0.0.1:${linkedAddress.port}${linkedPath}`;
    const linkedStatus = '991230042';
    await page.evaluate(
      ({ id, cover, original }) => {
        const pageFetch = window.fetch;
        window.fetch = function fixture(input, ...rest) {
          const url = new URL(input instanceof Request ? input.url : input, window.location.href);
          if (url.hostname === 'api.fxtwitter.com' && url.pathname.includes(`/status/${id}`)) {
            return Promise.resolve(
              Response.json({
                tweet: {
                  text: 'linked-picture',
                  media: { photos: [{ url: original }], mosaic: { formats: { jpeg: cover } } },
                },
              })
            );
          }
          return pageFetch.call(this, input, ...rest);
        };
      },
      { id: linkedStatus, cover: linkedCover, original: linkedOriginal }
    );
    const linkedEvent = await friend.send(
      talk,
      `https://x.com/diracfixture/status/${linkedStatus}`
    );
    const linkedRow = page.getByTestId('timeline').locator(`[data-message-id="${linkedEvent}"]`);
    const linkedImage = linkedRow.locator(`button > img[src="${linkedCover}"]`).last();
    const linkedReveal = linkedRow.getByRole('button', { name: 'View image' });
    await linkedImage.or(linkedReveal).first().waitFor(PATIENCE);
    if (await linkedReveal.count()) await linkedReveal.first().click(PATIENCE);
    await linkedImage.click(PATIENCE);
    const linkedBefore = await onDevice(linkedName);
    await page
      .getByRole('button', { name: /^Download(?: image)?$/ })
      .first()
      .click(PATIENCE);
    await pressSystemButton(/^save$/i, PATIENCE);
    await downloadSays(new RegExp(`^Downloaded ${linkedName}`));
    const linkedSaved = await savedOnDevice(linkedName, linkedBytes.length, linkedBefore, PATIENCE);
    assert.equal(linkedSaved.hash, sha256(linkedBytes), linkedSaved.path);
    await page.getByRole('button', { name: 'Close image viewer' }).first().click(PATIENCE);
    await checkPreviewVideos();

    // A file far larger than the Java heap (ANDROID_TEST_LARGE: "<mxc> <sha256>
    // <size>", a WebM video put on the homeserver beforehand: the test
    // servers refuse uploads that large). It plays and seeks as a video, and
    // saves whole. Asked for at once, it once ended the app with an
    // OutOfMemoryError.
    if (process.env.ANDROID_TEST_LARGE) {
      const [mxc, hash, size] = process.env.ANDROID_TEST_LARGE.split(' ');
      const length = Number(size);
      // Saved first, before anything previews it: the save reads the file
      // from the homeserver, a part at a time.
      await friend.sendEvent(talk, 'm.room.message', {
        msgtype: 'm.file',
        body: 'large-copy.webm',
        url: mxc,
        info: { mimetype: 'video/webm', size: length },
      });
      const largeBefore = await onDevice('large-copy');
      await clickDownload('large-copy.webm');
      await pressSystemButton(/^save$/i, { timeout: 600_000 });
      await downloadSays(/^Downloaded large-copy/, { timeout: 600_000 });
      const largeSaved = await savedOnDevice('large-copy', length, largeBefore, {
        timeout: 120_000,
      });
      assert.equal(largeSaved.hash, hash, largeSaved.path);
      const pid = (await phone.shell(`pidof ${pkg}`)).toString().trim();
      assert.ok(pid, 'the app is still running');
      await friend.sendEvent(talk, 'm.room.message', {
        msgtype: 'm.video',
        body: 'large-pattern.webm',
        url: mxc,
        info: { mimetype: 'video/webm', size: length, w: 640, h: 360, duration: 300_000 },
      });
      const watched = await page.waitForFunction(
        () => {
          const rows = Array.from(
            document.querySelectorAll('[data-testid="timeline"] [data-item-id]')
          );
          const item = rows.filter((r) => r.innerText.includes('large-pattern.webm')).pop();
          const player = item?.querySelector('video');
          if (item && !player) {
            Array.from(item.querySelectorAll('button'))
              .find((button) => button.innerText.trim() === 'Watch')
              ?.click();
          }
          return player && player.readyState >= 1 ? player.currentSrc || player.src : null;
        },
        null,
        { timeout: 300_000 }
      );
      const media = await page.evaluate(() =>
        window.__TAURI_INTERNALS__.convertFileSrc('', 'dirac-media')
      );
      assert.ok((await watched.jsonValue()).startsWith(media));
      const seeks = await page.evaluate(async () => {
        const rows = Array.from(
          document.querySelectorAll('[data-testid="timeline"] [data-item-id]')
        );
        const player = rows
          .filter((r) => r.innerText.includes('large-pattern.webm'))
          .pop()
          .querySelector('video');
        player.muted = true;
        const seekTo = (time) =>
          new Promise((resolve) => {
            const listening = new AbortController();
            const done = (value) => {
              listening.abort();
              resolve(value);
            };
            const { signal } = listening;
            player.addEventListener('seeked', () => done(Math.round(player.currentTime)), {
              signal,
            });
            player.addEventListener('error', () => done(`error ${player.error?.code}`), { signal });
            setTimeout(() => done(`stuck at ${player.currentTime}`), 120_000);
            player.currentTime = time;
          });
        return { end: await seekTo(290), middle: await seekTo(150), duration: player.duration };
      });
      console.log(`large video seeks: ${JSON.stringify(seeks)}`);
      assert.equal(seeks.end, 290);
      assert.equal(seeks.middle, 150);
      // A whole-file request for it is refused by the backend and asked for
      // in ranges by the page, so that no answer fills the Java heap.
      const whole = await page.evaluate(
        async ([scheme, account, address]) => {
          const [, server, id] = address.match(/^mxc:\/\/([^/]+)\/(.+)$/);
          const response = await fetch(
            `${scheme}${encodeURIComponent(account)}/download/${server}/${id}`
          );
          return { status: response.status };
        },
        [media, me.userId, mxc]
      );
      assert.equal(whole.status, 413);
    }
    // A call in a room: Element Call in the app's webview, with the
    // microphone and the camera, which the app asks Android for.
    await page.evaluate((hash) => {
      window.location.hash = hash;
    }, `#/home/${encodeURIComponent(talk)}/`);
    const callButton = page.getByTestId('room-call');
    await callButton.waitFor(PATIENCE);
    // Without a JWT service of the test's own no call starts: the button is
    // there exactly when the homeserver offers a transport itself (Synapse on
    // the test stacks names one whose service the suite cannot use).
    const offered = focus ? [] : await me.callTransports();
    offered.forEach((transport) => learn(transport.livekit_service_url ?? transport.url));
    if (!focus && offered.length) {
      // The button turns on once the app has found the transport.
      await eventually(async () => !(await callButton.isDisabled()), PATIENCE);
      console.log("call: the homeserver's own transport; no call without DIRAC_TEST_RTC_FOCUS");
    } else if (!focus) {
      assert.ok(await callButton.isDisabled(), 'a call button without a call transport');
      console.log('call: no transport');
    } else {
      const webUrl = process.env.CALL_TEST_WEB_URL;
      assert.ok(webUrl, 'CALL_TEST_WEB_URL: the web client, for the other side of the call');
      await checkCallPermissions(callButton);
      await page.locator('iframe[title="Call Embed"]').waitFor({ state: 'attached', ...PATIENCE });
      await shot('4-call');
      // Dirac's script in the call's frame, as the app packages it: loaded
      // before Element Call's module, and a token request at an older
      // service's missing `/get_token` is offered at its `/sfu/get`.
      const old = await startOldService();
      try {
        execFileSync('adb', [
          '-s',
          phone.serial(),
          'reverse',
          `tcp:${old.port}`,
          `tcp:${old.port}`,
        ]);
        const found = await page
          .frameLocator('iframe[title="Call Embed"]')
          .locator('body')
          .evaluate(probeFrame, old.url);
        checkFrame(assert, found, old.requests);
        console.log('call frame: legacy-jwt.js runs first, /sfu/get is asked after /get_token');
      } finally {
        old.close();
        try {
          execFileSync('adb', ['-s', phone.serial(), 'reverse', '--remove', `tcp:${old.port}`]);
        } catch {
          // The device went away: nothing to remove.
        }
      }

      // The other side: the second account in a browser, with the web client,
      // joins and must hear the phone.
      const browser = await chromium.launch({
        headless: true,
        args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
      });
      try {
        const context = await browser.newContext({ permissions: ['microphone', 'camera'] });
        await context.route(
          (url) => url.pathname === '/config.json',
          (route) =>
            route.fulfill({
              json: {
                defaultHomeserver: 0,
                homeserverList: [appHomeserver],
                allowCustomHomeservers: false,
                hashRouter: { enabled: true, basename: '/' },
              },
            })
        );
        const peer = await context.newPage();
        await peer.goto(`${webUrl}/#/login/${encodeURIComponent(appHomeserver)}/`);
        await peer.locator('input[name="usernameInput"]').fill(accounts[1].user);
        await peer.locator('input[name="passwordInput"]').fill(accounts[1].password);
        await peer.getByRole('button', { name: 'Sign In', exact: true }).click();
        await peer.locator(`[data-room-id="${talk}"]`).getByText('Talk').click(PATIENCE);
        const peerButton = peer.getByTestId('room-call');
        await eventually(
          async () => (await peerButton.getAttribute('aria-label')) === 'Join Call',
          PATIENCE
        );
        await peerButton.click();
        await eventually(async () => (await callMemberships(friend)) === 1, PATIENCE);
        // A remote track turns unmuted once its media arrives.
        const heard = await eventually(
          async () => {
            const audio = await peer
              .frameLocator('iframe[title="Call Embed"]')
              .locator('body')
              .evaluate(
                () =>
                  Array.from(document.querySelectorAll('audio'))
                    .flatMap((element) =>
                      element.srcObject instanceof MediaStream
                        ? element.srcObject.getAudioTracks()
                        : []
                    )
                    .filter((track) => track.readyState === 'live' && !track.muted).length
              )
              .catch(() => 0);
            return audio > 0 ? audio : undefined;
          },
          { timeout: 90_000, every: 1_000 }
        );
        console.log(`call: the phone joined, and the other side hears it (${heard} audio)`);
        await peer.getByRole('button', { name: 'End', exact: true }).first().click();
        await eventually(async () => (await callMemberships(friend)) === 0, PATIENCE);
      } finally {
        await browser.close();
      }
      await endPermissionTestCall();
    }
    // The same, encrypted (ANDROID_TEST_LARGE_ENCRYPTED: "<mxc> <sha256 of the
    // plaintext> <size> <the event's file, as base64url JSON, without url>"):
    // saved through the picker, decrypted a part at a time.
    if (process.env.ANDROID_TEST_LARGE_ENCRYPTED) {
      const [mxc, hash, size, encoded] = process.env.ANDROID_TEST_LARGE_ENCRYPTED.split(' ');
      const length = Number(size);
      const file = { ...JSON.parse(Buffer.from(encoded, 'base64url').toString()), url: mxc };
      await friend.sendEvent(talk, 'm.room.message', {
        msgtype: 'm.file',
        body: 'sealed-large.webm',
        file,
        info: { mimetype: 'video/webm', size: length },
      });
      const sealedBefore = await onDevice('sealed-large');
      const started = Date.now();
      await clickDownload('sealed-large.webm');
      await pressSystemButton(/^save$/i, { timeout: 600_000 });
      await downloadSays(/^Downloaded sealed-large/, { timeout: 600_000 });
      const sealedSaved = await savedOnDevice('sealed-large', length, sealedBefore, {
        timeout: 120_000,
      });
      assert.equal(sealedSaved.hash, hash, sealedSaved.path);
      console.log(
        `encrypted ${length} bytes saved in ${Math.round((Date.now() - started) / 1000)} s`
      );
      assert.ok((await phone.shell(`pidof ${pkg}`)).toString().trim(), 'the app is still running');
      // Shown inline, the same file is decrypted whole in the backend's
      // memory (a later item streams it): what happens is reported, not
      // asserted.
      const sealedVideo = await friend.sendEvent(talk, 'm.room.message', {
        msgtype: 'm.video',
        body: 'sealed-pattern.webm',
        file,
        info: { mimetype: 'video/webm', size: length, w: 640, h: 360, duration: 300_000 },
      });
      const inline = await (async () => {
        const item = page.getByTestId('timeline').locator(`[data-message-id="${sealedVideo}"]`);
        const watch = item.getByRole('button', { name: 'Watch', exact: true });
        const video = item.locator('video');
        const tooLarge = item.getByText('Too large to play here', { exact: true });
        const patience = { timeout: 300_000 };
        await watch.or(video).or(tooLarge).first().waitFor(patience);
        if (await watch.isVisible()) await watch.click(patience);
        await video.or(tooLarge).first().waitFor(patience);
        if (await tooLarge.isVisible()) return `does not play: ${await tooLarge.innerText()}`;
        await video.evaluate(
          (player) => {
            if (!(player instanceof HTMLVideoElement)) return;
            player.muted = true;
            player.play().catch(() => undefined);
          },
          undefined,
          patience
        );
        // Loading metadata alone leaves a video at HAVE_METADATA without
        // proving that it can decode and play any of the attachment.
        const played = await page.waitForFunction(
          (id) => {
            const item = document.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
            const player = item?.querySelector('video');
            return player && player.currentTime >= 0.25 && player.readyState >= 2 && !player.error
              ? player.duration
              : null;
          },
          sealedVideo,
          patience
        );
        return `plays (${await played.jsonValue()} s)`;
      })().catch((error) => `does not play: ${error.message.split('\n')[0]}`);
      const alive = (await phone.shell(`pidof ${pkg}`)).toString().trim();
      console.log(`encrypted large video inline: ${inline}; app ${alive ? 'running' : 'gone'}`);
    } else {
      console.log('note: ANDROID_TEST_LARGE_ENCRYPTED is not set');
    }
    if (!process.env.ANDROID_TEST_LARGE) {
      console.log('note: ANDROID_TEST_LARGE is not set; the 500 MB steps were skipped');
    }

    // A second account with Add Account, over the room list. Back closes the
    // dialog and leaves the first account as it was; signing in opens the new
    // account at its Home. Signing in to the first account again switches
    // back to it and says so.
    const secondOnly = await friend.createRoom({ name: 'Only the second account' });
    await showRoomList();
    const addAccount = page.getByTestId('add-account');
    const openAddAccount = async () => {
      await page.evaluate((server) => {
        window.location.hash = `#/home/?addAccount=1&addAccountServer=${encodeURIComponent(
          server
        )}`;
      }, appHomeserver);
      await addAccount.locator('input[name="usernameInput"]').waitFor(PATIENCE);
      await page.waitForFunction(
        () =>
          !document.body.innerText.includes('Looking for the homeserver') &&
          !document.querySelector('[aria-label="Looking for the homeserver…"]'),
        undefined,
        PATIENCE
      );
    };
    const signInThere = async ({ user, password }) => {
      await addAccount.locator('input[name="usernameInput"]').fill(user);
      await addAccount.locator('input[name="passwordInput"]').fill(password);
      await addAccount.getByRole('button', { name: 'Sign In', exact: true }).click();
    };
    await openAddAccount();
    await shot('4-add-account');
    await page.evaluate(() => /** @type {HTMLElement | null} */ (document.activeElement)?.blur());
    await eventually(async () => !(await keyboardShown()), { timeout: 15_000 });
    await back();
    await addAccount.waitFor({ ...PATIENCE, state: 'detached' });
    await row.waitFor(PATIENCE);
    assert.ok(await inFront(), 'Back from Add Account left the app');
    await openAddAccount();
    await signInThere(accounts[1]);
    await page.locator(`[data-room-id="${secondOnly}"]`).waitFor(PATIENCE);
    await addAccount.waitFor({ ...PATIENCE, state: 'detached' });
    await openAddAccount();
    await signInThere(accounts[0]);
    const alreadyIn = page.getByTestId('already-signed-in-notice');
    await alreadyIn.getByText(/^Switched to @.+, which was already signed in\.$/).waitFor(PATIENCE);
    await alreadyIn.getByRole('button', { name: 'OK' }).click();
    await row.waitFor(PATIENCE);
    assert.equal(await page.locator(`[data-room-id="${secondOnly}"]`).count(), 0);
    // The steps after this one expect the one account they had: the second
    // goes again, over a connection of the suite's own (the page reloads).
    await page.evaluate(installRawLink);
    const removed = await page.evaluate(
      (account) =>
        new Promise((resolve) => {
          let asked = false;
          /** @type {any} */
          let link;
          /** @type {any} */ (window)
            .__diracRawLink((/** @type {any} */ down) => {
              if (down?.t === 'res' && down.id === 1) resolve(down.ok ? true : down.error);
              // Removed as the user's press does: for the sign-in the account
              // list shows.
              if (down?.t === 'snap' && down.sub === 999 && !asked) {
                asked = true;
                const signIn = (down.data ?? []).find(
                  (/** @type {any} */ each) => each.account === account
                )?.signIn;
                const params = { account, reason: 'user', signIn };
                link
                  .send([{ t: 'req', id: 1, method: 'accounts.remove', params }])
                  .catch((/** @type {any} */ error) => resolve(String(error)));
              }
            })
            .then((/** @type {any} */ made) => {
              link = made;
              return link.send([{ t: 'sub', id: 999, stream: 'accounts', params: {} }]);
            })
            .catch((/** @type {any} */ error) => resolve(String(error)));
          setTimeout(() => resolve('no answer in 60 s'), 60_000);
        }),
      friend.userId
    );
    assert.equal(removed, true, JSON.stringify(removed));
    await page.reload();
    await row.waitFor(PATIENCE);
    console.log('add account: second account signed in, Back and the switch back work');
  }
  if (doing('navfiles')) await coldRefusal();
};

try {
  await run();
  if (pushWithoutNotifier || pushOnly) console.log('android push steps: ok');
  else if (previewVideosOnly) console.log('android preview video steps: ok');
  else if (callPermissionsOnly) console.log('android call permission steps: ok');
  else if (part && (part !== 'navfiles' || tlsStep)) console.log(`android app, part ${part}: ok`);
  else if (part)
    console.log(
      'android app, part navfiles: ok, WITHOUT the https step (ANDROID_TEST_TLS and ANDROID_TEST_TLS_CA are not set)'
    );
  else if (tlsStep) console.log('android app: ok');
  else
    console.log(
      'android app: ok, WITHOUT the https step (ANDROID_TEST_TLS and ANDROID_TEST_TLS_CA are not set)'
    );
} catch (error) {
  // The page may have stopped answering: each step has a while, and the
  // cleanup below runs whatever they do.
  await captureFailure({
    hide: () => within(() => page.evaluate(HIDE_SECRETS), DIAGNOSTIC_WAIT, false),
    capture: async () => {
      await within(() => shot('failure'), DIAGNOSTIC_WAIT);
      console.error(
        scrub(
          await within(
            () => page.evaluate(() => document.body.innerText),
            DIAGNOSTIC_WAIT,
            '(the page did not answer)'
          )
        ).slice(0, 1500)
      );
      const backs = await backsAsked(page);
      if (backs) console.error(`Backs the app was asked about: ${backs}`);
    },
  });
  const failure = error instanceof Error ? error : new Error(String(error));
  console.error(scrub(failure.stack ?? failure.message));
  process.exitCode = 1;
} finally {
  // Closing the device connection can hang after a run, which would hold the
  // emulator until the run's time is up: give it a few seconds, then leave.
  await Promise.race([
    phone.close().catch(() => undefined),
    new Promise((resolve) => {
      setTimeout(resolve, 10_000).unref();
    }),
  ]);
  await cleanDevice();
  spawnSync('adb', ['-s', phone.serial(), 'reverse', '--remove', `tcp:${proxy.port}`]);
  proxy.close();
}
process.exit(process.exitCode ?? 0);
