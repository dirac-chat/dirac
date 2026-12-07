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

export async function checkAndroidPushWake({ phone, pkg, send, inject, shown }) {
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
    (log) => received(log) === 30 && completed(log) === 30 && summarize(log).wake.length > 0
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
    const idleLog = await waitFor((log) => completed(log) === 1 && summarize(log).wake.length > 0);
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
}

export async function checkAndroidPushWithoutNotifier({ phone, pkg, event, send, inject }) {
  const shell = async (command) => (await phone.shell(command)).toString().trim();
  const logs = () => shell('logcat -d -s DiracPush:I Dirac:I RustStdoutStderr:I');
  const pid = () => shell(`pidof ${pkg}`);
  const queue = 'no_backup/pending-pushes';
  const keys = async () =>
    (await shell(`run-as ${pkg} ls ${queue}`)).split(/\s+/).filter((entry) => /^\d{19}-[\w-]{36}$/.test(entry)).sort();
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
    await shell(`run-as ${pkg} rm -rf ${queue} no_backup/androidx.work.workdb no_backup/androidx.work.workdb-shm no_backup/androidx.work.workdb-wal`);
    await shell('logcat -c');
  }

  async function recordBurst(id, count, high, unread = 1) {
    for (let index = 0; index < count; index += 1) {
      // The first push must fail without a notifier, so its account's later
      // records will wait behind it. Each broadcast has its own queue key.
      // eslint-disable-next-line no-await-in-loop
      await inject(id, high, unread);
    }
    const pending = await keys();
    assert.equal(pending.length, count, 'every broadcast must have a durable record');
    return pending;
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
  await assertFailedAndQueued('cold burst (30)', await recordBurst(event, 30, true));

  await reset();
  const idle = await send('Push in Doze without the notifier');
  try {
    await shell('dumpsys battery unplug');
    assert.match(await shell('dumpsys deviceidle force-idle'), /deep idle/i);
    await shell(`cmd deviceidle tempwhitelist -d 10000 ${pkg}`);
    await assertFailedAndQueued('Doze', await recordBurst(idle, 1, true));
  } finally {
    await shell('dumpsys deviceidle unforce');
    await shell('dumpsys battery reset');
    await shell(`cmd deviceidle tempwhitelist -r ${pkg}`);
  }

  await reset();
  // Unlike an event with no listeners, a count-only clear waits for its
  // acknowledgment until the native deadline. That leaves a real JNI call
  // in flight when the process dies and exercises the nullable room ID.
  const pending = await recordBurst(null, 30, false, 0);
  await waitFor((log) => handover(log) === pending[0]);
  assert(!failed(await logs(), pending[0]), 'the process must die during the first handover');
  const before = await pid();
  assert.match(before, /^\d+$/);
  await shell('logcat -c');
  await shell(`am kill ${pkg}`);
  if ((await pid()) === before) {
    await shell(`run-as ${pkg} kill -9 ${before}`);
    console.log('push process death: run-as kill after am kill left the active job running');
  }
  await eventually(async () => (await pid()) !== before, patience);
  assert.deepEqual(await keys(), pending, 'process death must preserve every queue key');
  await shell(`am broadcast --include-stopped-packages -n ${pkg}/chat.dirac.backend.StartReceiver`);
  await assertFailedAndQueued('process death (30)', pending);
  await reset();
}
