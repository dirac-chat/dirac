// A tapped notification and a shared text that come while the Android app
// starts over, at many moments from before the page's Restart until the new
// process is up: the app comes back once, with the room of the tap or with the
// share. Android gives such an opening to whichever process it still counts as
// the app's, and the restart itself starts the app as well.
//
// Two moments of a few milliseconds are lost to anybody (see
// chat.dirac.backend.Restart), and one opening that came in one of them may be
// missing, which is told: Android was carrying it out as it was asked to end
// the old activity (ENDING_MS before that at most), or started it in the old
// process between the signal that ends that one and its own letting go of it.
//
// Same needs as android.restart-renewal.mjs, with a homeserver of any kind;
// one account. It clears the app's data first. ANDROID_TEST_DELAYS takes other
// moments (milliseconds after the Restart, "-300,0,400").
/* eslint-disable no-console, no-await-in-loop */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { attach, pid, pkg, ready, shell, sleep, until } from './support/androidRenewal.mjs';
import { device } from './support/homeserver.mjs';
import { rawSignIn } from './support/rawLink.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || !account) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and DIRAC_TEST_ACCOUNTS are needed');
  process.exit(0);
}
const DELAYS = process.env.ANDROID_TEST_DELAYS?.split(',').map(Number) ?? [
  -400, -150, 0, 100, 200, 300, 400, 500, 600, 750, 900, 1200, 1600, 2200,
];
// 2 to 20 were measured, on a busy machine.
const ENDING_MS = 25;
const MISSED = 1;
const serial = process.env.ANDROID_SERIAL;

const mine = await device(homeserver, account);
const room = await mine.createRoom({ name: 'Tapped', preset: 'private_chat' });
const event = await mine.send(room, 'opened from a notification');

/** @type {Record<string, { command: (n: number) => string, arrived: (page: any, n: number) => Promise<boolean>, delays?: number[] }>} */
const openings = {
  'a tap': {
    // As the notification's own (`DiracNotifications`).
    command: (n) =>
      `cmd activity start-activity -n ${pkg}/.MainActivity -f 0x30000000 -a chat.dirac.action.OPEN_NOTIFICATION` +
      ` --es chat.dirac.extra.ACCOUNT '${mine.userId}' --es chat.dirac.extra.ROOM_ID '${room}'` +
      ` --es chat.dirac.extra.EVENT_ID '${event}' --es chat.dirac.extra.OPENS room` +
      ` --es chat.dirac.extra.TAP_ID tap-${n}`,
    arrived: (page) =>
      page.evaluate(
        ([to, at]) => {
          const where = decodeURIComponent(window.location.hash);
          return where.includes(to) && where.includes(at);
        },
        [room, event]
      ),
  },
  'a share': {
    command: () =>
      `cmd activity start-activity -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT shared-words -p ${pkg}`,
    // It asks which room to share to.
    arrived: (page) => page.getByText('Share', { exact: true }).first().isVisible(),
    // Fewer: an emulator bears some twenty restarts. None before the Restart:
    // the page has such a share by then, and carries it along itself.
    delays: DELAYS.filter((delay, index) => delay >= 0 && index % 3 === 0),
  },
};

/** When the log says `what` first, in milliseconds of the day. */
const at = (log, what) => {
  const [, h, m, s, ms] =
    log.find((line) => what.test(line))?.match(/ (\d\d):(\d\d):(\d\d)\.(\d{3})/) ?? [];
  return h === undefined ? undefined : ((+h * 60 + +m) * 60 + +s) * 1000 + +ms;
};

shell(`pm clear ${pkg}`);
// Else Android asks after the sign-in; there is no such question before 13.
shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS 2>/dev/null || true`);
shell(`am start -n ${pkg}/.MainActivity`);
let page = await attach();
await rawSignIn(page, homeserver, account);
await ready(page, mine.userId);

const failures = [];
let missed = 0;
let n = 0;
for (const [what, { command, arrived, delays = DELAYS }] of Object.entries(openings)) {
  for (const delay of delays) {
    n += 1;
    page = await attach();
    await page.evaluate(() => {
      window.location.hash = '#/home/';
    });
    await page.locator(`[data-room-id="${room}"]`).first().waitFor({ timeout: 60_000 });
    assert.equal(await arrived(page, n), false, `${what}: there before it came`);
    const old = pid();
    // At times the log is busy.
    shell('logcat -b all -c || { sleep 1; logcat -b all -c; }');
    // The opening is ready to go on the device, so that nothing but the
    // moment itself decides when it comes.
    const opening = spawn(
      'adb',
      [
        ...(serial ? ['-s', serial] : []),
        'shell',
        `echo ready; read go; sleep ${Math.max(delay, 0) / 1000}; ${command(n)}`,
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] }
    );
    const done = once(opening, 'exit');
    await once(opening.stdout, 'data');
    opening.stdin.write('go\n');
    if (delay < 0) await sleep(-delay);
    page
      .evaluate(() => {
        /** @type {any} */ (window).__TAURI_INTERNALS__.invoke(
          'plugin:dirac-host-tauri|restart',
          {}
        );
      })
      .catch(() => undefined);
    await done;
    await until('a new process', () => pid() && pid() !== old);
    // A restart that leads to another would show within this time.
    await sleep(4000);
    page = await attach();
    const came = await until(
      `${what}, ${delay} ms`,
      () => arrived(page, n),
      delay < 0 ? 30_000 : 20_000
    ).then(
      () => true,
      () => false
    );
    const log = shell(
      'logcat -d -v time -s ActivityManager:I ActivityTaskManager:I Process:I'
    ).split('\n');
    const own = pkg.replaceAll('.', '\\.');
    const starts = log.filter((line) => new RegExp(`Start proc \\d+:${own}/`).test(line)).length;
    const opened = at(log, /START u0 .*(OPEN_NOTIFICATION|action\.SEND)/);
    const died = at(log, new RegExp(`(Process ${own} \\(pid ${old}\\) has died|Killing ${old}:)`));
    const signal = at(log, new RegExp(`Sending signal\\. PID: ${old} `));
    const after = opened !== undefined && died !== undefined ? opened - died : NaN;
    // A share that came before the restart began is the page's by then, which
    // carries what it has along itself when its own button is pressed.
    const began = at(log, /START u0 .*backend\.Restart/);
    const pages = what === 'a share' && !came && opened <= began;
    const events = shell("logcat -d -b events -v time | grep -E '(wm|am)_'").split('\n');
    const ending = at(
      events,
      /(wm|am)_(finish|destroy)_activity.*MainActivity,.*finish-and-remove-task/
    );
    // Android's own word that an opening went with the old process.
    const dropped = at(events, /MainActivity,starting-proc-removed/);
    const excused =
      !came &&
      ((opened >= ending - ENDING_MS && opened <= ending + 5) ||
        (opened >= signal && opened <= Math.max(died, dropped ?? 0)));
    if (excused) missed += 1;
    const verdict = (came && 'ok') || (pages && 'the page had it') || 'LOST';
    console.log(
      `${verdict}: ${what} asked for ${delay} ms after the Restart, ${after} ms after the old process, ` +
        `which was sent its end ${died - signal} ms before, ${starts} new process${
          starts === 1 ? '' : 'es'
        }`
    );
    if (!came) {
      // How it went: what was started, and what Android did with the activities.
      [...log, ...events]
        .filter((line) => line.includes(pkg) || line.includes(`PID: ${old} `))
        .sort((a, b) => a.slice(0, 18).localeCompare(b.slice(0, 18)))
        .forEach((line) => console.log(line.slice(0, 300)));
    }
    if (!came && !excused && !pages) failures.push(`${what}, ${delay} ms: lost`);
    if (starts !== 1) failures.push(`${what}, ${delay} ms: ${starts} new processes`);
    if (what === 'a share') await page.reload();
  }
}
if (missed > MISSED) failures.push(`${missed} came as the old activity or process ended`);
assert.deepEqual(failures, []);
console.log(`every opening arrived, but for ${missed} as the old activity or process ended`);
process.exit(0);
