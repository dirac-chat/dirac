import assert from 'node:assert/strict';
import { eventually } from './homeserver.mjs';

const patience = { timeout: 150_000, every: 200 };

function summarize(log) {
  const handover = Array.from(log.matchAll(/handover key=[\w-]+ latency_ms=(\d+)/g), ([, value]) =>
    Number(value)
  );
  const wake = [];
  let started = false;
  for (const [, lifetime] of log.matchAll(/wake_started|wake_stopped lifetime_ms=(\d+)/g)) {
    if (lifetime === undefined) started = true;
    else if (started) {
      started = false;
      wake.push(Number(lifetime));
    }
  }
  return { handover, wake };
}

const recordKey = /^\d{19}-[\w-]{36}$/;
const journal = 'no_backup/pending-pushes.journal';

// The live records of the push queue's journal, oldest first: lines add
// ("A", an alert or a clear; "C", a catch-up marker) or retire ("R") one.
function liveRecords(text) {
  const live = new Map();
  text.split('\n').forEach((line) => {
    const fields = line.split('\t');
    const complete = (fields[0] === 'A' && fields.length === 8) || (fields[0] === 'C' && fields.length === 6);
    if (complete && recordKey.test(fields[1])) live.set(fields[1], fields);
    else if (fields[0] === 'R') live.delete(fields[1]);
  });
  return [...live.keys()].sort().map((key) => {
    const fields = live.get(key);
    let kind = 'clear';
    if (fields[0] === 'C') kind = 'catch-up';
    else if (fields[4]) kind = 'alert';
    return { key, kind, fields };
  });
}

function readJournal(output) {
  return output.includes('No such file') ? '' : output;
}

// With the homeserver out of reach (the phone online, its homeserver not),
// every handover fails. A push that reached the phone is never given up: not
// after more failed runs than the old limit of five, each after a process
// stop, nor after a reboot; once the homeserver answers again it is shown,
// without a new push. Plain adb throughout: the reboot ends the page and
// Playwright's device connection, so this runs last.
async function checkOwedPushOutlivesFailures({
  pkg,
  send,
  inject,
  sendElsewhere,
  injectElsewhere,
  elsewhereName,
  adb,
  homeserverReachable,
  roomName,
}) {
  const logs = () => adb('logcat', '-d', '-s', 'DiracPush:I');
  const pid = () => adb('shell', `pidof ${pkg} || true`).trim();
  const records = () => liveRecords(readJournal(adb('shell', `run-as ${pkg} cat ${journal} 2>&1 || true`)));
  const keys = () => records().map(({ key }) => key);
  const handovers = (log, key) => log.split(`handover key=${key} `).length - 1;
  const failures = (log, key) => log.split(`handled key=${key} result=false`).length - 1;
  const waitFor = (condition, timeout = patience.timeout) =>
    eventually(async () => {
      const log = logs();
      return condition(log) && log;
    }, { timeout, every: 1_000 });
  const stopProcess = async () => {
    const before = pid();
    if (!before) return;
    adb('shell', 'am', 'kill', pkg);
    if (pid() === before) adb('shell', 'run-as', pkg, 'kill', '-9', before);
    await eventually(async () => pid() !== before, patience);
  };
  const shownNow = (text, name = roomName) => {
    const dump = adb('shell', 'dumpsys', 'notification', '--noredact');
    const active = dump.split('Notification List:')[1]?.split('Enqueued Notification List:')[0] ?? '';
    return active
      .split('NotificationRecord(')
      .some((entry) => entry.includes(`pkg=${pkg} `) && (entry.includes(text) || entry.includes(name)));
  };

  adb('shell', 'am', 'force-stop', pkg);
  adb('logcat', '-c');
  homeserverReachable(false);
  try {
    const owedText = `Push owed through failures ${Date.now() % 100000}`;
    const owed = await send(owedText);
    await inject(owed, true);
    const [key] = keys();
    assert.ok(key, 'the owed push has a record');
    await waitFor((log) => failures(log, key) >= 1);
    for (let round = 1; round <= 6; round += 1) {
      // eslint-disable-next-line no-await-in-loop
      await stopProcess();
      // A new push starts a run at once, and that run tries the owed one again.
      // eslint-disable-next-line no-await-in-loop
      await inject(await send(`Push after stop ${round}`), true);
      // eslint-disable-next-line no-await-in-loop
      await waitFor((log) => failures(log, key) > round);
    }
    const kept = keys();
    assert.equal(kept[0], key, 'seven failed handovers kept the owed push');
    assert.equal(kept.length, 7, 'every push that failed is kept');
    assert(!shownNow(owedText), 'nothing was shown while the homeserver was out of reach');
    console.log(`push failing 7 times across 6 process stops: ${kept.length} retained`);

    // More alerts than Android would show at once, in a second
    // conversation: the account keeps 50, and the first conversation's 7
    // collapse into one catch-up, through process stops.
    for (let index = 1; index <= 50; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      if (index % 10 === 0) await stopProcess();
      // eslint-disable-next-line no-await-in-loop
      await injectElsewhere(await sendElsewhere(`Push past the bound ${index}`), true);
    }
    const bounded = records();
    assert.equal(bounded.filter(({ kind }) => kind === 'alert').length, 50, 'the account keeps 50 alerts');
    const markers = bounded.filter(({ kind }) => kind === 'catch-up');
    assert.equal(markers.length, 1, 'its oldest collapse into one catch-up');
    assert.match(markers[0].fields[3], /^7=/, 'the catch-up stands for the 7 alerts of the first conversation');
    assert(!shownNow(owedText), 'still nothing shown');
    console.log(`push past the bound: ${bounded.length} records, 50 alerts and one catch-up`);

    const reversed = adb('reverse', '--list')
      .split('\n')
      .map((line) => line.trim().split(/\s+/).slice(-2))
      .filter((pair) => pair.length === 2 && pair.every((end) => end.startsWith('tcp:')));
    adb('reboot');
    await eventually(async () => {
      try {
        return adb('shell', 'getprop', 'sys.boot_completed').trim() === '1';
      } catch {
        return false;
      }
    }, { timeout: 240_000, every: 2_000 });
    reversed.forEach(([onDevice, host]) => adb('reverse', onDevice, host));
    // Nothing new arrives: WorkManager's persisted run hands the queue over,
    // the catch-up first.
    await waitFor(
      (log) => handovers(log, markers[0].key) > 0 && failures(log, markers[0].key) > 0,
      300_000
    );
    assert.deepEqual(keys(), bounded.map((record) => record.key), 'a reboot keeps every owed push');
    console.log('push after reboot: handed over again by itself, all retained');

    adb('logcat', '-c');
    homeserverReachable(true);
    // Still no new push: the next retry delivers what was owed, the
    // catch-up included.
    await waitFor((log) => log.includes(`handled key=${markers[0].key} result=true`), 300_000);
    await eventually(async () => keys().length === 0, { timeout: 300_000, every: 2_000 });
    // Both conversations: the first one's from the catch-up alone.
    await eventually(async () => shownNow('Push after stop 6'), patience);
    await eventually(async () => shownNow('Push past the bound 50', elsewhereName), patience);
    console.log('push owed through failures, a reboot and the bound: shown once the homeserver answered');
  } finally {
    homeserverReachable(true);
  }
}

export async function checkAndroidPushWake({
  phone,
  pkg,
  send,
  inject,
  sendElsewhere,
  injectElsewhere,
  elsewhereName,
  shown,
  adb,
  homeserverReachable,
  roomName,
}) {
  const shell = async (command) => (await phone.shell(command)).toString().trim();
  const logs = () => shell('logcat -d -s DiracPush:I');
  const pid = () => shell(`pidof ${pkg}`);
  const handled = (log) =>
    Array.from(log.matchAll(/handled key=([\w-]+) result=true/g), ([, key]) => key);
  const completed = (log) => new Set(handled(log)).size;
  const received = (log) => Array.from(log.matchAll(/recorded key=/g)).length;
  const waitFor = (condition) =>
    eventually(async () => {
      const log = await logs();
      return condition(log) && log;
    }, patience);
  const allowWake = () => shell(`cmd deviceidle tempwhitelist -d 10000 ${pkg}`);
  const wipeLog = () => shell('logcat -c');

  async function events(count, label) {
    const list = [];
    for (let index = 0; index < count; index += 1) {
      // These are sent before injection so the burst measures Android delivery.
      // eslint-disable-next-line no-await-in-loop
      list.push(await send(`${label} ${index + 1}`));
    }
    return list;
  }

  async function deliver(list, high) {
    for (const event of list) {
      // eslint-disable-next-line no-await-in-loop
      await inject(event, high);
    }
  }

  function report(phase, log) {
    const { handover, wake } = summarize(log);
    const range = (times) =>
      times.length ? `${Math.min(...times)}–${Math.max(...times)} ms` : 'none';
    console.log(
      `push ${phase}: receipt to handover ${range(handover)}, wake lifetime ${range(wake)}`
    );
  }

  await wipeLog();
  const burst = await events(30, 'Push burst');
  // The fake broadcast replaces the high-priority FCM transport. Give it
  // the temporary foreground-service exemption that real FCM would supply.
  await allowWake();
  await deliver(burst, true);
  const burstLog = await waitFor(
    (log) => received(log) === 30 && completed(log) === 30
  );
  await shown('Push burst 30');
  report('burst (30)', burstLog);

  await wipeLog();
  const [idle] = await events(1, 'Push in Doze');
  try {
    await shell('dumpsys battery unplug');
    assert.match(await shell('dumpsys deviceidle force-idle'), /deep idle/i);
    await allowWake();
    await inject(idle, true);
    const idleLog = await waitFor((log) => completed(log) === 1);
    assert(!idleLog.includes('wake_started'), 'a push shown at once needs no wake service');
    await shown('Push in Doze 1');
    report('Doze', idleLog);
  } finally {
    await shell('dumpsys deviceidle unforce');
    await shell('dumpsys battery reset');
    await shell(`cmd deviceidle tempwhitelist -r ${pkg}`);
  }

  await wipeLog();
  const interrupted = await events(30, 'Push across process death');
  await deliver(interrupted, false);
  await waitFor((log) => log.includes('handover key='));
  const before = await pid();
  assert.match(before, /^\d+$/, 'the process was running with pending work');
  assert(completed(await logs()) < interrupted.length, 'the process must die during the batch');
  await shell(`am kill ${pkg}`);
  // Active expedited jobs can make a process ineligible for am kill.
  if ((await pid()) === before) {
    await shell(`run-as ${pkg} kill -9 ${before}`);
    console.log('push process death: run-as kill after am kill left the active job running');
  }
  await eventually(async () => (await pid()) !== before, patience);
  // Start only the process, without a UI or a new push. Recovery or the
  // persisted WorkManager job must drain what survived the process death.
  await shell(`am broadcast -n ${pkg}/chat.dirac.backend.StartReceiver`);
  const recovered = await waitFor(
    (log) => received(log) === interrupted.length && completed(log) === interrupted.length
  );
  assert.equal(
    handled(recovered).length,
    interrupted.length,
    'acknowledged records never run again'
  );
  assert(!recovered.includes('wake_started'), 'normal priority never requests a push wake service');
  await shown('Push across process death 30');
  report('process death (30)', recovered);

  await checkOwedPushOutlivesFailures({
    pkg,
    send,
    inject,
    sendElsewhere,
    injectElsewhere,
    elsewhereName,
    adb,
    homeserverReachable,
    roomName,
  });
}

export async function checkAndroidPushWithoutNotifier({ phone, pkg, event, send, inject }) {
  const shell = async (command) => (await phone.shell(command)).toString().trim();
  const logs = () => shell('logcat -d -s DiracPush:I Dirac:I RustStdoutStderr:I');
  const pid = () => shell(`pidof ${pkg}`);
  const queue = 'no_backup/pending-pushes';
  const keys = async () =>
    liveRecords(readJournal(await shell(`run-as ${pkg} cat ${journal} 2>&1 || true`))).map(({ key }) => key);
  const handover = (log) => /handover key=([\w-]+)/.exec(log)?.[1];
  const waitFor = (condition) => eventually(async () => {
    const log = await logs();
    return condition(log) && log;
  }, patience);
  const failed = (log, key) =>
    /dirac_host_tauri::android: a push was handled outcome=Failed[^\n]*nothing (?:listens for|acknowledges) the account's notifications/.test(log) &&
    log.includes(`handled key=${key} result=false`);

  async function reset() {
    // The test owns this debug installation. Isolate the phases while keeping
    // the real sign-in and the registered Matrix pusher on disk.
    await shell(`am force-stop ${pkg}`);
    await shell(`run-as ${pkg} rm -rf ${queue} ${journal} no_backup/androidx.work.workdb no_backup/androidx.work.workdb-shm no_backup/androidx.work.workdb-wal`);
    await shell('logcat -c');
  }

  // Ends the process the way Android does under memory pressure: not a Force
  // Stop, which would put the package in the stopped state.
  async function stopProcess() {
    const before = await pid();
    if (!before) return;
    await shell(`am kill ${pkg}`);
    // Active expedited jobs can make a process ineligible for am kill.
    if ((await pid()) === before) await shell(`run-as ${pkg} kill -9 ${before}`);
    await eventually(async () => (await pid()) !== before, patience);
  }

  async function record(ids, high, unread = 1) {
    for (let index = 0; index < ids.length; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      await inject(ids[index], high, unread);
    }
    return keys();
  }

  async function sendAll(count, label) {
    const list = [];
    for (let index = 0; index < count; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      list.push(await send(`${label} ${index + 1}`));
    }
    return list;
  }

  async function assertFailedAndQueued(phase, pending) {
    const first = pending[0];
    const log = await waitFor((output) => handover(output) === first && failed(output, first));
    assert(!log.includes('result=true'), 'no notification was acknowledged');
    assert(!log.includes('wake_started'), 'the short service needs the notifier notification');
    assert.deepEqual(await keys(), pending, 'the failed push and all later pushes stay queued');
    const { handover: times } = summarize(log);
    console.log(`push ${phase}: Backend::push Failed and ${pending.length} retained, handover ${times[0]} ms, no wake service`);
  }

  await reset();
  const burst = await record(await sendAll(30, 'Push without the notifier'), true);
  assert.equal(burst.length, 30, 'every distinct push has a durable record');
  await assertFailedAndQueued('cold burst (30)', burst);

  await reset();
  // The same event pushed again and again (a homeserver retrying) is one
  // record, however long its handling keeps failing.
  const repeated = await record(Array(30).fill(event), true);
  assert.equal(repeated.length, 1, 'thirty pushes of one event leave one record');
  assert.equal((await logs()).split('coalesced key=').length - 1, 29);
  await assertFailedAndQueued('one event pushed 30 times', repeated);

  await reset();
  const idle = await send('Push in Doze without the notifier');
  try {
    await shell('dumpsys battery unplug');
    assert.match(await shell('dumpsys deviceidle force-idle'), /deep idle/i);
    await shell(`cmd deviceidle tempwhitelist -d 10000 ${pkg}`);
    await assertFailedAndQueued('Doze', await record([idle], true));
  } finally {
    await shell('dumpsys deviceidle unforce');
    await shell('dumpsys battery reset');
    await shell(`cmd deviceidle tempwhitelist -r ${pkg}`);
  }

  await reset();
  // Unlike an event with no listeners, a count-only clear waits for its
  // acknowledgment until the native deadline. That leaves a real JNI call
  // in flight when the process dies and exercises the nullable room ID.
  // Thirty clears leave at most two records: one with the backend and one
  // waiting behind it, which covers every later one.
  const clears = await record(Array(30).fill(null), false, 0);
  assert(clears.length >= 1 && clears.length <= 2, `thirty clears left ${clears.length} records`);
  await waitFor((log) => handover(log) === clears[0]);
  assert(!failed(await logs(), clears[0]), 'the process must die during the first handover');
  await shell('logcat -c');
  await stopProcess();
  assert.deepEqual(await keys(), clears, 'process death must preserve every queue key');
  await shell(`am broadcast --include-stopped-packages -n ${pkg}/chat.dirac.backend.StartReceiver`);
  await assertFailedAndQueued('process death (clears)', clears);

  await reset();
}
