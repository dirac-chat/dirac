/* eslint-disable no-console, no-await-in-loop, no-restricted-syntax, no-loop-func */
// The desktop app in the normal case, for comparing two builds of the link
// between its window and its backend: how long a room takes to open, how
// long a message takes to show, and the CPU the app's processes (the app and
// WebKit's own) spend at rest and while a busy room streams. It prints one
// JSON result; nothing passes or fails.
//
// Linux only, run as desktop.webdriver.mjs is (DIRAC_APP, WEBDRIVER_URL, an X
// display, DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS).
//   LINK_REST_MIN (3), LINK_REST_RUNS (3), LINK_BUSY_MIN (3).

import { readFileSync, readdirSync } from 'node:fs';
import { device } from './support/homeserver.mjs';
import { eventually, webdriver } from './support/webdriver.mjs';

const app = process.env.DIRAC_APP;
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!app || !homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_APP, DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are needed');
  process.exit(0);
}
const REST_MIN = Number(process.env.LINK_REST_MIN ?? 3);
const REST_RUNS = Number(process.env.LINK_REST_RUNS ?? 3);
const BUSY_MIN = Number(process.env.LINK_BUSY_MIN ?? 3);
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const log = (...parts) => console.log(new Date().toISOString(), ...parts);

const [mine, other] = await Promise.all(accounts.slice(0, 2).map((one) => device(homeserver, one)));
const rooms = {};
for (const name of ['One', 'Two', 'Busy']) {
  const roomId = await mine.createRoom({ name, preset: 'private_chat', invite: [other.userId] });
  await other.join(roomId);
  for (let n = 0; n < 20; n += 1) {
    await other.send(roomId, `${name} line ${n}`);
  }
  rooms[name] = roomId;
}

const wd = webdriver(process.env.WEBDRIVER_URL ?? 'http://127.0.0.1:4444');
const session = await wd.session({ browserName: 'wry', 'tauri:options': { application: app } });
const js = (script, ...args) => session.execute(script, ...args);
const exists = (css) => js('return !!document.querySelector(arguments[0])', css);

await eventually(() => exists('input[name="usernameInput"]'), {
  timeout: 60_000,
  what: 'the login page',
});
await js('location.hash = arguments[0]', `#/login/${encodeURIComponent(homeserver)}/`);
await eventually(
  () =>
    js(
      `const server = Array.from(document.querySelectorAll('input'))
         .some((input) => input.value === arguments[0]);
       return !!document.querySelector('input[name="usernameInput"]') && server
         && !document.body.innerText.includes('Looking for the homeserver') && !document.querySelector('[aria-label="Looking for the homeserver…"]');`,
      homeserver
    ),
  { timeout: 60_000, what: "the homeserver's login form" }
);
const [user] = await session.find('input[name="usernameInput"]');
await session.type(user, accounts[0].user);
const [password] = await session.find('input[name="passwordInput"]');
await session.type(password, accounts[0].password);
const [submit] = await session.find('button[type="submit"]');
await session.click(submit);
await eventually(() => exists(`[data-room-id="${rooms.Busy}"]`), {
  timeout: 120_000,
  what: 'the room list',
});

const shows = (roomId) =>
  js(
    `const composer = document.querySelector('[data-testid="room-composer"]');
     return decodeURIComponent(location.hash).includes(arguments[0])
       && !!document.querySelector('[data-testid="timeline"] [data-item-id]')
       && (composer?.innerText ?? '').includes('Send a message');`,
    roomId
  );
const open = async (roomId) => {
  const since = Date.now();
  await js('location.hash = arguments[0]', `#/home/${encodeURIComponent(roomId)}/`);
  await eventually(() => shows(roomId), { timeout: 60_000, interval: 20, what: 'the room' });
  return Date.now() - since;
};
const timelineHas = (text) =>
  js(
    `return Array.from(document.querySelectorAll('[data-testid="timeline"] [data-item-id]'))
       .some((row) => row.innerText.includes(arguments[0]))`,
    text
  );

// The app's process and everything under it (WebKit's web and network processes).
const appPid = () => {
  const pids = readdirSync('/proc').filter((p) => /^\d+$/.test(p));
  return pids.find((p) => {
    try {
      return readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0')[0] === app;
    } catch {
      return false;
    }
  });
};
const root = appPid();
if (!root) throw new Error('the app process is not to be found');
const family = () => {
  const parents = new Map();
  for (const p of readdirSync('/proc').filter((one) => /^\d+$/.test(one))) {
    try {
      const after = readFileSync(`/proc/${p}/stat`, 'utf8').split(') ')[1].split(' ');
      parents.set(p, after[1]);
    } catch {
      // gone meanwhile
    }
  }
  const out = new Set([root]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [p, parent] of parents) {
      if (!out.has(p) && out.has(parent)) {
        out.add(p);
        grew = true;
      }
    }
  }
  return [...out];
};
const sample = () => {
  const all = {};
  for (const p of family()) {
    try {
      const after = readFileSync(`/proc/${p}/stat`, 'utf8').split(') ')[1].split(' ');
      let switches = 0;
      for (const task of readdirSync(`/proc/${p}/task`)) {
        const status = readFileSync(`/proc/${p}/task/${task}/status`, 'utf8');
        for (const m of status.matchAll(/ctxt_switches:\s+(\d+)/g)) switches += Number(m[1]);
      }
      all[p] = { ticks: Number(after[11]) + Number(after[12]), switches };
    } catch {
      // gone meanwhile
    }
  }
  return all;
};
const spent = (before, after) => {
  const both = Object.keys(after).filter((p) => p in before);
  return {
    ticks: both.reduce((sum, p) => sum + after[p].ticks - before[p].ticks, 0),
    switches: both.reduce((sum, p) => sum + after[p].switches - before[p].switches, 0),
    processes: both.length,
  };
};

const results = { roomOpenMs: [], messageDelayMs: [], rest: [], busy: undefined };
results.firstOpenMs = await open(rooms.One);
await sleep(5_000);
for (let n = 0; n < 10; n += 1) {
  results.roomOpenMs.push(await open(n % 2 === 0 ? rooms.Two : rooms.One));
  await sleep(2_000);
}
for (let n = 0; n < 10; n += 1) {
  const text = `delay probe ${n} ${Date.now()}`;
  const since = Date.now();
  await other.send(rooms.One, text);
  await eventually(() => timelineHas(text), { timeout: 30_000, interval: 20, what: text });
  results.messageDelayMs.push(Date.now() - since);
  await sleep(1_000);
}
log('open and delivery:', JSON.stringify(results));

await sleep(30_000);
for (let run = 0; run < REST_RUNS; run += 1) {
  const before = sample();
  await sleep(REST_MIN * 60_000);
  results.rest.push({ run, minutes: REST_MIN, ...spent(before, sample()) });
  log(`rest ${run}:`, JSON.stringify(results.rest.at(-1)));
}

// A busy room on screen: two messages a second for BUSY_MIN minutes.
await open(rooms.Busy);
await sleep(5_000);
const before = sample();
const end = Date.now() + BUSY_MIN * 60_000;
let sent = 0;
while (Date.now() < end) {
  await other.send(rooms.Busy, `busy ${sent} ${'word '.repeat(30)}`).catch(() => undefined);
  sent += 1;
  await sleep(500);
}
const last = `busy end ${Date.now()}`;
const lastSent = Date.now();
await other.send(rooms.Busy, last);
await eventually(() => timelineHas(last), { timeout: 60_000, interval: 20, what: last });
results.busy = {
  minutes: BUSY_MIN,
  sent,
  lastShownMs: Date.now() - lastSent,
  ...spent(before, sample()),
};
log('busy:', JSON.stringify(results.busy));

console.log(`LINK-NORMAL ${JSON.stringify(results)}`);
await session.end().catch(() => undefined);
process.exit(0);
