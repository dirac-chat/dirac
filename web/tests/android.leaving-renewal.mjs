// The app leaves the screen on Android, or a push has it work off the
// screen, while its session is being renewed: the homeserver has carried the
// renewal out and takes the refresh token no more, but its answer is still on
// its way (`support/tokenGate.mjs`). Android freezes a process that shows
// nothing after some ten seconds and may end it at any time; with a renewal
// under way it does neither until the answer is stored, and may again after
// that. The account is signed in at the app's next start.
//
// - Home pressed during the renewal.
// - A push of a message, whose fetch finds the token run out.
// - The same where it runs out just after the fetch: the brief sync after the
//   push sets the renewal off, and ends long before its answer.
//
// The pushes need the shell's push receiver and Firebase in the build
// (scripts/prepare-android-debug-push.mjs); ANDROID_TEST_PUSHES=0 leaves them
// out. The suite takes the account's pusher off the homeserver before it
// hands the app a push, so that none comes by Firebase. ANDROID_TEST_CASES
// takes some ("home", "push", "sync").
//
// Same needs as android.app.mjs; two accounts. It clears the app's data first.
/* eslint-disable no-console, no-await-in-loop, no-restricted-syntax */
import assert from 'node:assert/strict';
import {
  SIGNED_IN,
  adb,
  attach,
  pid,
  pkg,
  ready,
  shell,
  sleep,
  standing,
  until,
} from './support/androidRenewal.mjs';
import { device } from './support/homeserver.mjs';
import { rawSignIn } from './support/rawLink.mjs';
import { tokenGate } from './support/tokenGate.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
assert.ok(homeserver && accounts.length > 1, 'DIRAC_TEST_HOMESERVER and two accounts');
// How long the answer is held back: longer than the ten seconds after which
// Android freezes a process without a window, and after which a brief sync
// has ended.
const HELD = 16_000;
const cases = (
  process.env.ANDROID_TEST_CASES ??
  (process.env.ANDROID_TEST_PUSHES === '0' ? 'home' : 'home,push,sync')
).split(',');

const mine = await device(homeserver, accounts[0]);
const writer = await device(homeserver, accounts[1]);
const { userId } = mine;
const room = await writer.createRoom({
  name: 'Renewal',
  preset: 'private_chat',
  invite: [userId],
});
await mine.join(room);

const home = () => shell('input keyevent KEYCODE_HOME');
/** Ends the app's process if Android may end it, and only then. */
const mayEnd = () => {
  shell(`am kill ${pkg}`);
  return !pid();
};
/** Whether Android runs the job that holds the process for a renewal. */
const jobRuns = () =>
  shell(`dumpsys activity services ${pkg}`)
    .split('\n')
    .some((line) => line.includes('ServiceRecord{') && line.includes('.RenewalJob'));
const push = async (tag, text) => {
  const event = await writer.send(room, text);
  const told = shell(
    `am broadcast --include-stopped-packages -n ${pkg}/chat.dirac.DiracDebugPushReceiver` +
      ` -a chat.dirac.DEBUG_PUSH --es tag '${tag}' --es room_id '${room}'` +
      ` --es event_id '${event?.event_id ?? event}' --ei unread 1 --ez high_priority true`
  );
  assert.match(told, /result=-1$/m, 'the push receiver recorded the push');
};

const through = async (which) => {
  const gate = await tokenGate(homeserver, { strictRefresh: true });
  const { port } = new URL(gate.url);
  adb(['reverse', `tcp:${port}`, `tcp:${port}`]);
  let release = () => undefined;
  try {
    shell(`pm clear ${pkg}`);
    shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS 2>/dev/null || true`);
    shell(`am start -n ${pkg}/.MainActivity`);
    let page = await attach();
    await rawSignIn(page, gate.url, accounts[0]);
    await ready(page, userId);
    await attach();

    let tag;
    if (which !== 'home') {
      const pusher = await until('the pusher', async () => {
        const { pushers } = await mine.get('/pushers');
        return pushers.find((one) => one.app_id === pkg && one.data?.tag);
      });
      tag = pusher.data.tag;
      await mine.post('/pushers/set', { app_id: pkg, pushkey: pusher.pushkey, kind: null });
      // As a push finds it: closed, with nothing under way.
      home();
      await until('the process to end', mayEnd);
    }
    gate.hold = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    const renewed = gate.renewed;
    if (which === 'sync') gate.expireAfter = /\/rooms\/[^/]+\/messages$/;
    else gate.expire();
    if (tag) await push(tag, `By ${which}`);
    await until('a renewal', () => gate.renewed > renewed);
    const since = Date.now();
    const during = pid();
    if (which === 'home') home();
    let job = false;
    while (Date.now() - since < HELD) {
      job ||= which === 'home' && jobRuns();
      assert.ok(!mayEnd(), `${which}: Android could end it after ${Date.now() - since} ms`);
      await sleep(500);
    }
    assert.equal(pid(), during, `${which}: another process`);
    // Else Android merely had not ended it yet.
    assert.ok(job || which !== 'home', 'home: no job held the process');
    release();
    const answered = Date.now();
    await until('the process to be given back', mayEnd, 60_000);
    const back = Date.now() - answered;

    shell(`am start -n ${pkg}/.MainActivity`);
    page = await attach();
    // What a refused token does shows a while later.
    const after = await standing(page, userId, 15_000);
    console.log(
      `${which}: held for ${HELD} ms, given back ${back} ms after the answer, ` +
        `the account is ${after}, ${gate.refused} refused renewals`
    );
    assert.match(after, SIGNED_IN, `${which}: the account`);
    assert.equal(gate.refused, 0, `${which}: a spent refresh token was sent`);
    assert.ok(gate.taken, `${which}: nothing was asked with the new token`);
  } finally {
    release();
    gate.close();
    try {
      adb(['reverse', '--remove', `tcp:${port}`]);
    } catch {
      // Gone with the device.
    }
  }
};

for (const which of cases) await through(which);
console.log('the login lives');
process.exit(0);
