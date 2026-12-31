// Drives the Android app's process through what Android does to it, and
// checks that the backend is the process's own, one per process, whether an
// activity started it or not:
//
// - Back at the root keeps the process and the page;
// - an activity created in a process that already had one (it replaces the
//   one before, as after Android destroyed the activity while something
//   kept the process) starts over in a new process with its intent: a
//   picture shared to it arrives, the sessions are intact, and from the
//   launcher on no frame leaves the theme the page shows (system dark and
//   light, a theme chosen against the system's); a change of the font's
//   size, which recreates the activity, does the same; the old process
//   keeps answering Android (a push) until it is ended;
// - the start in the new process is lost (its process is killed as it
//   begins, which has Android drop the activity): it is made again, the
//   shared picture arrives once; not while the screen is off or once the
//   person has gone Home; when every start is lost the launcher is shown;
//   a start that only takes long is the one there is;
// - the activity's cold start and a push's start at the same moment, five
//   times: one backend, set up once;
// - the shell starts the process without any activity, as a push does: the
//   backend starts with no account's session restored, as only a push that
//   names an account restores it; the activity opened afterwards uses that
//   backend (no second one, the folder's lock held once), with every
//   session intact;
// - `am kill` of the app in the background, and a removed task (a swipe
//   from Recents, for which Android mostly ends the process), then a
//   start in a new process.
//
// It prints how long a start without a window took, for the number of
// accounts in DIRAC_TEST_ACCOUNTS, all of which it signs in.
//
// With ANDROID_TEST_PREVIOUS_APK and ANDROID_TEST_APK it first signs the
// accounts in on that earlier build, installs this one over it and starts
// it without a window, then opens it: every session the earlier build kept
// is restored.
//
// Same needs as android.app.mjs: the test build installed on the device adb
// sees (ANDROID_SERIAL), its webview open to the suite, the homeserver
// reachable from the device, and the accounts; ffmpeg for the frames. It
// clears the app's data first. ANDROID_TEST_SCREENSHOTS keeps the frame
// strips.

import { installRawLink, rawSignIn } from './support/rawLink.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { _android as android } from 'playwright-core';
import { checkRecreatedActivity } from './support/androidStart.mjs';
import { device, png } from './support/homeserver.mjs';
import { scrubber } from './support/scrub.mjs';
import { androidDevices } from './support/androidDevice.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const { scrub } = scrubber(homeserver);
const PATIENCE = 90_000;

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
    // eslint-disable-next-line no-await-in-loop
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    // eslint-disable-next-line no-await-in-loop
    await sleep(250);
  }
};
/**
 * Runs `script` in a root shell, then returns adb to an ordinary one, and
 * returns what it printed. adbd restarts both times and forgets reversed
 * ports, so they are put back; the device's pages are let go first.
 */
const asRoot = async (script) => {
  const reversed = adb('reverse', '--list')
    .split('\n')
    .map((line) => line.trim().split(/\s+/).slice(-2))
    .filter((pair) => pair.length === 2 && pair.every((end) => end.startsWith('tcp:')));
  const become = async (command, root) => {
    try {
      adb(command);
    } catch {
      // The connection closes under the restart: the shell it comes back
      // with is what counts.
    }
    await until(
      root ? 'a root shell' : 'an ordinary shell',
      () => {
        try {
          return (adb('shell', 'id', '-u').trim() === '0') === root;
        } catch {
          return false;
        }
      },
      30_000
    );
  };
  try {
    await become('root', true);
    return adb('shell', script);
  } finally {
    // An ordinary shell after, whatever happened: the emulators are shared.
    await become('unroot', false);
    reversed.forEach(([onDevice, host]) => adb('reverse', onDevice, host));
  }
};
/** The app's own lines in the system log since it was last cleared. */
const log = () =>
  adb('logcat', '-d', '-v', 'brief')
    .split('\n')
    .filter((line) => line.includes('dirac_host_tauri'));
const activities = () =>
  shell('dumpsys activity activities')
    .split('\n')
    .filter((line) => line.includes(`${pkg}/.MainActivity`) && line.includes('Hist'));

const devices = async () => {
  const phones = await androidDevices(android);
  return serial ? phones.find((one) => one.serial() === serial) : phones[0];
};
let phone = await devices();
assert.ok(phone, 'no Android device');
const shots = process.env.ANDROID_TEST_SCREENSHOTS;

/**
 * Lets go of the device's pages: Playwright shows the pages it is attached
 * to a light system, which a recording of the app's own colors must not
 * see.
 */
const detach = () =>
  Promise.race([
    phone?.close().catch(() => undefined),
    new Promise((resolve) => {
      setTimeout(resolve, 5000);
    }),
  ]);

/**
 * The app's page in the process running now, once it has loaded: the
 * newest one, as the page of an activity that went may still be closing.
 */
const attach = async () => {
  const current = await until("the app's process", () => Number(pid()));
  const page = await until("the page of the app's process", async () => {
    try {
      const webview = phone
        .webViews()
        .filter((view) => view.pkg() === pkg && view.pid() === current)
        .at(-1);
      if (!webview) return undefined;
      const pages = (await webview.page()).context().pages();
      const born = await Promise.all(
        pages.map((each) => each.evaluate(() => performance.timeOrigin).catch(() => 0))
      );
      const newest = pages[born.indexOf(Math.max(...born))];
      return Math.max(...born) > 0 ? newest : undefined;
    } catch {
      return undefined;
    }
  });
  await page.waitForFunction(() => document.readyState === 'complete', null, {
    timeout: PATIENCE,
  });
  await page.emulateMedia({ colorScheme: null });
  return page;
};

const signIn = (page, account) => rawSignIn(page, homeserver, account);

/** The accounts the page shows signed in, by the backend's registry. */
const signedIn = async (page) => {
  await page.evaluate(installRawLink);
  return page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(null), 30000);
        /** @type {any} */ (window)
          .__diracRawLink((down) => {
            if (down.t !== 'snap' || down.sub !== 1) return;
            clearTimeout(timer);
            const data = down.data?.items ?? down.data;
            const items = Array.isArray(data) ? data : Object.values(data ?? {});
            resolve(
              items
                .map((item) => item?.value ?? item)
                .filter((item) => item?.phase === 'ready')
                .map((item) => item.userId)
            );
          })
          .then((link) => link.send({ t: 'sub', id: 1, stream: 'accounts', params: {} }))
          .catch(reject);
      })
  );
};

/** The page shows the client of signed-in accounts, not the login screen. */
const showsClient = (page) =>
  page.waitForFunction(
    () =>
      !document.querySelector('input[name="usernameInput"]') &&
      document.body.innerText.trim().length > 0,
    null,
    { timeout: PATIENCE }
  );

/** Every account is signed in, on the backend the page reaches. */
const sessionsIntact = async (page, users) => {
  await showsClient(page);
  const shown = await until('the accounts', async () => {
    const ready = await signedIn(page);
    return ready?.length >= users.length && ready;
  });
  assert.deepEqual([...shown].sort(), [...users].sort(), 'the signed-in accounts');
  await page.reload();
};

// With both, the accounts are signed in on an earlier build of the app
// (ANDROID_TEST_PREVIOUS_APK), and this build (ANDROID_TEST_APK) is
// installed over it: its start without a window finds them where the
// earlier build kept them.
const previousApk = process.env.ANDROID_TEST_PREVIOUS_APK;
const currentApk = process.env.ANDROID_TEST_APK;

/** The activity in front, as `package/class`. */
const inFront = () =>
  /ResumedActivity[:=] *ActivityRecord\{\S+ \S+ ([^\s}]+)/.exec(
    shell('dumpsys activity activities')
  )?.[1] ?? '';
/** Processes Android has started for the app since the log was cleared. */
const born = () =>
  adb('logcat', '-d', '-v', 'brief')
    .split('\n')
    .filter((line) => line.includes('Start proc') && line.includes(`:${pkg}/`)).length;

/** Starts of the app's activity the app made itself since then. */
const madeStarts = () =>
  adb('logcat', '-d', '-v', 'brief')
    .split('\n')
    .filter((line) => line.includes('START u0') && line.includes(`cmp=${pkg}/.MainActivity`))
    .filter((line) => Number(/ from uid (\d+)/.exec(line)?.[1]) >= 10000).length;

/**
 * Runs `launch`, which has the app start over, and `signal`s the first of its
 * new processes as it begins, or, with `all`, every one until `Restart` is
 * gone; then runs `after`, at once, with the last of them in `$last`. All of
 * it is one script on the device, of root, but for `launch`: root has no
 * picture to share. Android may take its ten seconds to notice that a process
 * ended before it had said a word. A process killed as Android hands it the
 * activity leaves Android with an activity it goes on waiting for: that is no
 * lost start, and it is tried again.
 */
const meetStart = async (launch, signal, { after = ':', all = false } = {}, tries = 4) => {
  await detach();
  adb('logcat', '-c');
  const gone = `[ -z "$(pidof ${pkg}:restart)" ]`;
  const over = all ? `${gone} && sleep 0.2 && ${gone}` : 'true';
  const said = await asRoot(
    `last=$(pidof ${pkg}); su shell ${launch} >/dev/null 2>&1; met=0; end=$(($(date +%s) + 90)); ` +
      `while [ $(date +%s) -lt $end ]; do now=$(pidof ${pkg}); ` +
      `if [ -n "$now" ] && [ "$now" != "$last" ]; then ` +
      `kill -${signal} $now && { met=$((met + 1)); last=$now; }; fi; ` +
      `[ $met -gt 0 ] && ${over} && break; done; ` +
      `{ ${after}; } >/dev/null 2>&1; echo "met=$met last=$last"`
  );
  phone = await until(
    'the device after adbd restarted',
    () => devices().catch(() => undefined),
    30_000
  );
  const [, met, last] = /met=(\d+) last=(\d*)/.exec(said) ?? [];
  assert.ok(Number(met) > 0, `the new process: ${said}`);
  if (/Killing \d+:\S+ \(adj -?\d+\): error during init/.test(adb('logcat', '-d'))) {
    assert.ok(tries > 1, 'every process was killed too late');
    console.log('killed too late: again');
    shell(`am force-stop ${pkg}`);
    await until('the app stopped', () => !pid());
    shell('input keyevent KEYCODE_WAKEUP');
    shell(`am start -n ${pkg}/.MainActivity`);
    await showsClient(await attach());
    return meetStart(launch, signal, { after, all }, tries - 1);
  }
  return last;
};

/** The start `Restart` makes in the new process is lost, or takes long. */
const lostStarts = async ({ users, tapIntent, opened }) => {
  const over = `am start -n ${pkg}/.MainActivity -f 0x10008000`;
  const here = () => inFront() === `${pkg}/.MainActivity`;
  // Left under the app, it would come up once that goes.
  const nothingLeft = () =>
    until(
      'the window of the restart to go',
      () => !shell('dumpsys activity activities').includes(`${pkg}/chat.dirac.backend.Restart`),
      10_000
    );

  // Android 12 starts a process it lost again by itself; 15 mostly drops the
  // activity with it.
  let dropped = false;
  const sharedName = `dirac-lost-${Date.now()}.png`;
  const sharedPath = `/sdcard/Pictures/${sharedName}`;
  await phone.push(png(80, [160, 90, 30]), sharedPath);
  const scan = `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${sharedPath}`;
  try {
    shell(scan);
    const id = await until(
      'the shared picture in the media store',
      () =>
        /_id=(\d+)/.exec(
          shell(
            `content query --uri content://media/external/images/media --projection _id --where "_display_name='${sharedName}'"`
          )
        )?.[1]
    );
    const uri = `content://media/external/images/media/${id}`;
    await meetStart(
      `am start -n ${pkg}/.MainActivity -f 0x10008001 -a android.intent.action.SEND -d ${uri} -t image/png --eu android.intent.extra.STREAM ${uri}`,
      'KILL'
    );
    await until('the app after its start was lost', here, 30_000);
    const page = await attach();
    await page.getByText('Share', { exact: true }).first().waitFor({ timeout: PATIENCE });
    await sessionsIntact(page, users);
    const copied = adb('logcat', '-d', '-s', 'ShareTarget:*').match(/copyShare: copied/g) ?? [];
    assert.equal(copied.length, 1, 'the shared picture did not arrive once');
    assert.equal(activities().length, 1, 'more than one activity');
    assert.equal(born(), 2, 'processes, the lost one included');
    dropped = /removed with pending start/.test(adb('logcat', '-d'));
    assert.equal(madeStarts(), dropped ? 2 : 1, 'starts the app made');
    await nothingLeft();
    console.log('lost start: made again, the share there once');
  } finally {
    shell(`rm -f ${sharedPath}`);
    shell(scan);
  }

  // Slow, but not lost: the new process stands still as it begins.
  const slow = await meetStart(tapIntent('0x10008000'), 'STOP', {
    after: 'sleep 6; kill -CONT $last; sleep 5',
  });
  await until('the slow start', here, 30_000);
  assert.equal(pid(), slow, 'the slow start was started over');
  assert.equal(born(), 1, 'more than one process');
  assert.equal(activities().length, 1, 'more than one activity');
  const page = await attach();
  await opened(page);
  await sessionsIntact(page, users);
  await nothingLeft();
  console.log('slow start: the only one, with its intent');

  // Its process never says a word, and Android gives the start up after ten
  // seconds. By then it may have closed the window behind its own for the
  // start: the launcher shows then, as for any app, but nothing blank.
  if (dropped) {
    await meetStart(over, 'STOP', { after: 'sleep 12; kill -CONT $last' });
    await until(
      'the app or the launcher after the start was given up',
      () => here() || !inFront().startsWith(`${pkg}/`),
      30_000
    );
    const again = here();
    if (!again) shell(`am start -n ${pkg}/.MainActivity`);
    await until('the app', here, 30_000);
    await sessionsIntact(await attach(), users);
    assert.equal(activities().length, 1, 'more than one activity');
    await nothingLeft();
    console.log(`start given up by Android: ${again ? 'made again' : 'the launcher'}`);
  }

  // Lost, and the person has gone Home: the app does not come after them.
  await meetStart(over, 'KILL', {
    after:
      'cmd activity start-activity -a android.intent.action.MAIN -c android.intent.category.HOME; sleep 12',
  });
  assert.ok(!inFront().startsWith(`${pkg}/`), `after Home: ${inFront()}`);
  assert.equal(madeStarts(), 1, 'starts the app made after Home');
  shell(`am start -n ${pkg}/.MainActivity`);
  await until('the app, opened again', here, 30_000);
  await sessionsIntact(await attach(), users);
  await nothingLeft();
  console.log('lost start, then Home: the app stays away until it is opened');

  // Lost, and the screen goes off: made again once it is on.
  await meetStart(over, 'KILL', { after: 'input keyevent KEYCODE_SLEEP; sleep 12' });
  assert.equal(madeStarts(), 1, 'starts the app made behind the dark screen');
  shell('input keyevent KEYCODE_WAKEUP');
  shell('wm dismiss-keyguard');
  await until('the app after the screen was on again', here, 30_000);
  await sessionsIntact(await attach(), users);
  await nothingLeft();
  console.log('lost start, screen off: made again once it is on');

  // Every one is lost: no more are made, and nothing blank stays.
  if (!dropped) {
    console.log('every start lost: not here, Android makes them again itself');
    return;
  }
  await meetStart(over, 'KILL', { all: true });
  await until('the end of the attempts', () => !inFront().startsWith(`${pkg}/`), 30_000);
  await sleep(3000);
  assert.ok(!inFront().startsWith(`${pkg}/`), `after the last attempt: ${inFront()}`);
  assert.equal(madeStarts(), 4, 'starts the app made');
  shell(`am start -n ${pkg}/.MainActivity`);
  await until('the app, opened again', here, 30_000);
  await sessionsIntact(await attach(), users);
  await nothingLeft();
  console.log('every start lost: four, then the launcher, and the app opens again');
};

const run = async () => {
  if (previousApk && currentApk) adb('install', '-r', '-d', previousApk);
  shell(`pm clear ${pkg}`);
  shell(`am start -n ${pkg}/.MainActivity`);
  let page = await attach();
  const users = [];
  // One after the other, as a person signs in.
  // eslint-disable-next-line no-restricted-syntax
  for (const account of accounts) users.push(await signIn(page, account)); // eslint-disable-line no-await-in-loop
  await page.reload();
  await sessionsIntact(page, users);
  console.log(`signed in ${users.length} account(s)`);

  if (previousApk && currentApk) {
    shell(`am force-stop ${pkg}`);
    adb('install', '-r', '-d', currentApk);
    await until('the app stopped', () => !pid());
    adb('logcat', '-c');
    assert.match(shell(`am broadcast -n ${pkg}/chat.dirac.backend.StartReceiver`), /result=1/);
    const restored = await until('the accounts restored without a window', () =>
      log().find((line) => line.includes('the accounts were restored without a window'))
    );
    assert.match(
      restored,
      new RegExp(`accounts=${users.length} ready=0`),
      `the earlier build's sessions: ${restored}`
    );
    assert.ok(!log().some((line) => line.includes('elsewhere than the app')), 'two folders');
    shell(`am start -n ${pkg}/.MainActivity`);
    page = await attach();
    await sessionsIntact(page, users);
    console.log("the earlier build's accounts: restored without a window, then shown");
  }

  // Back at the root: the task goes to the background, the process and the
  // page stay.
  const first = pid();
  shell('input keyevent KEYCODE_BACK');
  await sleep(2000);
  assert.equal(activities().length, 1, 'Back destroyed the activity');
  assert.equal(pid(), first, 'Back ended the process');
  shell(`am start -n ${pkg}/.MainActivity`);
  await sessionsIntact(page, users);
  console.log('Back, then open: same process, same page');

  // An activity created in a process that already had one (here it replaces
  // the one before; Android does the same when it destroyed the activity
  // while something kept the process) starts over in a new process with its
  // own intent: Tauri gives its window, its page and its plugins to the
  // first activity of a process alone. A picture shared to it arrives.
  const sharedName = `dirac-lifecycle-${Date.now()}.png`;
  const sharedPath = `/sdcard/Pictures/${sharedName}`;
  await phone.push(png(80, [30, 90, 160]), sharedPath);
  try {
    shell(`am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${sharedPath}`);
    const sharedId = await until(
      'the shared picture in the media store',
      () =>
        /_id=(\d+)/.exec(
          shell(
            `content query --uri content://media/external/images/media --projection _id --where "_display_name='${sharedName}'"`
          )
        )?.[1]
    );
    const sharedUri = `content://media/external/images/media/${sharedId}`;
    adb('logcat', '-c');
    // New task, clear task, read grant: as an app that shares does, into the
    // running app.
    shell(
      `am start -n ${pkg}/.MainActivity -f 0x10008001 -a android.intent.action.SEND -d ${sharedUri} -t image/png --eu android.intent.extra.STREAM ${sharedUri}`
    );
    const second = await until('a new process', () => {
      const now = pid();
      return now && now !== first && now;
    });
    page = await attach();
    await page.getByText('Share', { exact: true }).first().waitFor({ timeout: PATIENCE });
    assert.match(adb('logcat', '-d', '-s', 'ShareTarget:*'), /copyShare: copied/);
    await sessionsIntact(page, users);
    assert.equal(pid(), second, 'the new process ended');
    console.log('activity replaced: a new process, the share and the sessions there');
  } finally {
    shell(`rm -f ${sharedPath}`);
    shell(`am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${sharedPath}`);
  }

  // Opened again before Restart's window is there: on Android 10 and 11 that
  // goes to the activity that is replaced, which stays until Restart covers
  // it. The app is there afterwards, once. Not on later ones, where that
  // activity is gone by then: an emulator takes only so many restarts.
  if (Number(shell('getprop ro.build.version.sdk')) < 31) {
    const before = pid();
    shell(
      `am start -n ${pkg}/.MainActivity -f 0x10008000 & sleep 0.1; am start -n ${pkg}/.MainActivity; wait`
    );
    await until('a new process', () => pid() && pid() !== before);
    page = await attach();
    await sessionsIntact(page, users);
    // The old process, had it stayed in front, would have ended itself by now.
    await sleep(5000);
    assert.equal(activities().length, 1, 'opened again while it starts over: not there once');
    await sessionsIntact(page, users);
    console.log('opened again while it starts over: there once');
  }

  // While it is being ended, the old process keeps answering Android: a
  // push arriving then (here the start a push makes, from the shell) is
  // handled at once, not left to time out, which Android punishes with "not
  // responding" or by ending the process. Restart, which ends the old
  // process as soon as its window is drawn, is held still meanwhile; the
  // old process ends itself a few seconds later if Restart has not.
  {
    const leaving = pid();
    adb('logcat', '-c');
    await detach();
    const probe = await asRoot(
      `am start -n ${pkg}/.MainActivity -f 0x10008000 >/dev/null; ` +
        `until r=$(pidof ${pkg}:restart); do :; done; kill -STOP $r; ` +
        `from=$(cut -d' ' -f1 /proc/uptime); ` +
        `answer=$(am broadcast -n ${pkg}/chat.dirac.backend.StartReceiver | tail -n 1); ` +
        `to=$(cut -d' ' -f1 /proc/uptime); now=$(pidof ${pkg}); kill -CONT $r; ` +
        `echo "now=$now from=$from to=$to answer=$answer"`
    );
    // adbd has just restarted twice: for a moment the device can refuse
    // the connection Playwright opens to it.
    phone = await until(
      'the device after adbd restarted',
      () => devices().catch(() => undefined),
      30_000
    );
    const [, answering, from, to, answer] =
      /now=(\d*) from=([\d.]+) to=([\d.]+) answer=(.*)/.exec(probe) ?? [];
    const took = Math.round((Number(to) - Number(from)) * 1000);
    assert.equal(answering, leaving, `the old process was gone before it answered: ${probe}`);
    assert.match(answer ?? '', /result=1/, `the old process's answer: ${probe}`);
    assert.ok(took < 2000, `the old process answered after ${took} ms`);
    await until('a new process', () => {
      const now = pid();
      return now && now !== leaving && now;
    });
    page = await attach();
    await sessionsIntact(page, users);
    assert.doesNotMatch(
      adb('logcat', '-d', '-b', 'events', '-s', 'am_anr'),
      new RegExp(pkg.replaceAll('.', '\\.'))
    );
    console.log(`being ended: the old process answered in ${took} ms, then a new process`);
  }

  // A tap on one of the app's notifications opens its account at the room
  // and the message: into the running app from the background, and as a new
  // activity in a process that already had one, which starts over in a new
  // process with the tap's intent. The intent is the one the notification
  // carries (`DiracNotifications`); the main suite taps a real one.
  const other = await device(homeserver, accounts[0]);
  const tapRoom = await other.createRoom({ name: 'Tapped', preset: 'private_chat' });
  const tapEvent = await other.send(tapRoom, 'opened from a notification');
  await page.evaluate(() => {
    window.location.hash = '#/home/';
  });
  await page.locator(`[data-room-id="${tapRoom}"]`).first().waitFor({ timeout: PATIENCE });
  const tapIntent = (flags) =>
    `am start -n ${pkg}/.MainActivity -f ${flags} -a chat.dirac.action.OPEN_NOTIFICATION` +
    ` --es chat.dirac.extra.ACCOUNT '${other.userId}' --es chat.dirac.extra.ROOM_ID '${tapRoom}'` +
    ` --es chat.dirac.extra.EVENT_ID '${tapEvent}' --es chat.dirac.extra.OPENS room`;
  const opened = (at) =>
    until('the tapped room at its message', () =>
      at
        .evaluate(
          ([room, event]) => {
            const where = decodeURIComponent(window.location.hash);
            return where.includes(room) && where.includes(event);
          },
          [tapRoom, tapEvent]
        )
        .catch(() => false)
    );
  shell('input keyevent KEYCODE_HOME');
  await sleep(1500);
  const beforeTap = pid();
  // New task and single top, as the notification's intent.
  shell(tapIntent('0x30000000'));
  await opened(page);
  assert.equal(pid(), beforeTap, 'a tap into the running app started a new process');
  console.log('notification tap: the running app opened the room at the message');
  await page.evaluate(() => {
    window.location.hash = '#/home/';
  });
  // New task and clear task: a new activity, as after Android destroyed the
  // one before while the process lived on.
  shell(tapIntent('0x10008000'));
  await until('a new process', () => {
    const now = pid();
    return now && now !== beforeTap && now;
  });
  page = await attach();
  await opened(page);
  await sessionsIntact(page, users);
  console.log('notification tap: a new activity opened the room at the message, in a new process');

  await lostStarts({ users, tapIntent, opened });
  page = await attach();

  // A change of configuration the manifest does not take itself (the
  // font's size) recreates the activity: the app starts over the same way.
  const fontScale = shell('settings get system font_scale');
  const fontSize = async (scale) => {
    const before = pid();
    shell(`settings put system font_scale ${scale}`);
    await until('a new process', () => pid() && pid() !== before);
    page = await attach();
    await sessionsIntact(page, users);
  };
  try {
    await fontSize('1.3');
  } finally {
    // Back to the usual size: the same again.
    await fontSize(fontScale === 'null' ? '1.0' : fontScale);
  }
  console.log('font size changed: a new process, the sessions there');

  // The new activity comes in the theme the page shows, from its first
  // frame: the system's, or the one chosen in the app.
  const night = /: (yes|no|auto|custom)/.exec(shell('cmd uimode night'))?.[1];
  try {
    // eslint-disable-next-line no-restricted-syntax
    for (const theme of [
      { name: 'recreated-system-dark', system: 'dark', chosen: undefined },
      { name: 'recreated-chosen-dark-system-light', system: 'light', chosen: 'dark' },
      { name: 'recreated-chosen-light-system-dark', system: 'dark', chosen: 'light' },
      { name: 'recreated-system-light', system: 'light', chosen: undefined },
    ]) {
      const expected = theme.chosen ?? theme.system;
      shell(`cmd uimode night ${theme.system === 'dark' ? 'yes' : 'no'}`);
      // The choice, made as the settings page makes it.
      /* eslint-disable no-await-in-loop */
      await page.evaluate((chosen) => {
        const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
        if (chosen) {
          settings.useSystemTheme = false;
          settings.themeId = `${chosen}-theme`;
        } else {
          settings.useSystemTheme = true;
          delete settings.themeId;
        }
        localStorage.setItem('settings', JSON.stringify(settings));
        window.location.reload();
      }, theme.chosen ?? null);
      page = await attach();
      await page.waitForFunction(
        (name) => document.documentElement.classList.contains(name),
        `${expected}-theme`,
        { timeout: PATIENCE }
      );
      // From the launcher, the activity still alive behind it.
      shell('input keyevent KEYCODE_HOME');
      await sleep(1500);
      const before = pid();
      await detach();
      await checkRecreatedActivity({
        adb,
        serial,
        pkg,
        expected,
        name: theme.name,
        shots,
        launch: () => shell(`am start -n ${pkg}/.MainActivity -f 0x10008000`),
      });
      await until('a new process', () => pid() && pid() !== before);
      phone = await devices();
      page = await attach();
      await page.waitForFunction(
        (name) => document.documentElement.classList.contains(name),
        `${expected}-theme`,
        { timeout: PATIENCE }
      );
      /* eslint-enable no-await-in-loop */
    }
  } finally {
    if (night) shell(`cmd uimode night ${night}`);
  }
  await sessionsIntact(page, users);
  console.log('activity replaced in each theme: no frame out of it');

  // Started without any activity, as for a push: then opened.
  shell(`am force-stop ${pkg}`);
  await until('the app stopped', () => !pid() && activities().length === 0);
  adb('logcat', '-c');
  const sent = Date.now();
  const broadcast = shell(`am broadcast -n ${pkg}/chat.dirac.backend.StartReceiver`);
  const answered = Date.now() - sent;
  assert.match(broadcast, /result=1/, broadcast);
  const restored = await until('the accounts restored without a window', () =>
    log().find((line) => line.includes('the accounts were restored without a window'))
  );
  assert.equal(activities().length, 0, 'an activity was created');
  const headless = pid();
  assert.ok(headless, 'the process ended');
  const took = restored.match(/took=(\S+)/)?.[1];
  // No account's session is restored before a push names it or the app
  // opens: the start without a window is quick whatever their number.
  assert.match(restored, new RegExp(`accounts=${users.length} ready=0`), restored);
  console.log(
    `start without a window, ${users.length} account(s): broadcast answered in ${answered} ms, accounts restored ${took} after the backend's start`
  );
  shell(`am start -n ${pkg}/.MainActivity`);
  page = await attach();
  await sessionsIntact(page, users);
  assert.equal(pid(), headless, 'opening the app started another process');
  const lines = log();
  assert.equal(
    lines.filter((line) => line.includes('the backend keeps its data here')).length,
    1,
    'the backend was set up twice'
  );
  assert.ok(!lines.some((line) => line.includes('elsewhere than the app')), 'two folders');
  assert.ok(!lines.some((line) => line.includes('in use')), 'a second opener of the folder');
  console.log('opened after the start without a window: one backend, sessions intact');

  // The activity's cold start and a push's start at the same moment, five
  // times: one backend, set up once, Tauri's runtime given once (a second
  // would panic), and the sessions there.
  const shellAsync = (command) =>
    new Promise((resolve) => {
      execFile('adb', [...(serial ? ['-s', serial] : []), 'shell', command], () => resolve());
    });
  // eslint-disable-next-line no-restricted-syntax
  for (const round of [1, 2, 3, 4, 5]) {
    /* eslint-disable no-await-in-loop */
    shell(`am force-stop ${pkg}`);
    await until('the app stopped', () => !pid() && activities().length === 0);
    adb('logcat', '-c');
    await Promise.all([
      shellAsync(`am start -n ${pkg}/.MainActivity`),
      shellAsync(`am broadcast -n ${pkg}/chat.dirac.backend.StartReceiver`),
    ]);
    page = await attach();
    await sessionsIntact(page, users);
    const all = adb('logcat', '-d', '-v', 'brief');
    assert.equal(
      log().filter((line) => line.includes('the backend keeps its data here')).length,
      1,
      `round ${round}: the backend was set up more than once`
    );
    assert.ok(!/panicked|runtime already initialized/.test(all), `round ${round}: a panic`);
    /* eslint-enable no-await-in-loop */
  }
  console.log('cold start and a push at the same moment, five times: one backend');

  // Killed in the background, then a cold start.
  shell('input keyevent KEYCODE_HOME');
  await sleep(2000);
  shell(`am kill ${pkg}`);
  await until('the process to end', () => !pid());
  shell(`am start -n ${pkg}/.MainActivity`);
  page = await attach();
  await sessionsIntact(page, users);
  console.log('am kill, then open: sessions intact');

  // A removed task (a swipe from Recents): Android ends the process, but not one
  // whose window took too long to close, as on a busy phone. One that lives on
  // has had its activity: the app starts over.
  const task = shell('dumpsys activity activities').match(
    new RegExp(`Task\\{\\w+ #(\\d+)[^}]*A=\\d+:${pkg.replaceAll('.', '\\.')}`)
  )?.[1];
  assert.ok(task, 'the task');
  shell(`am stack remove ${task}`);
  const removed = pid();
  const ended = await until('the process to end', () => !pid(), 10_000).catch(() => false);
  // Android clears it away a moment after its process has ended.
  await until('the activity to go with its task', () => activities().length === 0, 10_000);
  shell(`am start -n ${pkg}/.MainActivity`);
  await until('a new process', () => pid() && pid() !== removed);
  page = await attach();
  await sessionsIntact(page, users);
  console.log(
    `task removed${
      ended ? '' : ', the process lived on'
    }, then open: sessions intact in a new process`
  );
};

try {
  await run();
  console.log('android lifecycle: ok');
} catch (error) {
  const failure = error instanceof Error ? error : new Error(String(error));
  console.error(scrub(failure.stack ?? failure.message));
  // What Android and the app said about the app's activities and processes.
  try {
    const said = adb('logcat', '-d', '-v', 'brief')
      .split('\n')
      .filter((line) =>
        /ActivityTaskManager|ActivityManager|AndroidRuntime|DiracBackend|dirac_host_tauri|FATAL/.test(
          line
        )
      )
      .filter((line) => line.includes('dirac') || /AndroidRuntime|FATAL/.test(line))
      .slice(-40);
    console.error(scrub(said.join('\n')));
  } catch {
    // The device is gone.
  }
  process.exitCode = 1;
} finally {
  await Promise.race([
    phone.close().catch(() => undefined),
    new Promise((resolve) => {
      setTimeout(resolve, 10_000).unref();
    }),
  ]);
}
process.exit(process.exitCode ?? 0);
