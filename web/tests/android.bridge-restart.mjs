/* eslint-disable no-console, no-await-in-loop, no-restricted-syntax, no-loop-func */
// Permanent loss of replies, sends, or both. The automatic recovery suite
// covers transient losses. Here the restart fallback must keep the draft and
// every byte of the files not yet sent: picked in the app, and shared to it,
// whose bytes only the app has, each a small one and one of 20 MB.
//
//   DIRAC_TEST_HOMESERVER, DIRAC_TEST_ACCOUNTS (two), ANDROID_SERIAL,
//   ANDROID_TEST_SCREENSHOTS (pictures), LINK_ONLY=a,b (some).
import { rawSignIn } from './support/rawLink.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { _android as android } from 'playwright-core';
import { device, png } from './support/homeserver.mjs';
import { androidDevices } from './support/androidDevice.mjs';
import { openSettings } from './support/openSettings.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
assert.ok(homeserver && accounts.length >= 2, 'DIRAC_TEST_HOMESERVER and two accounts');
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;

const shots = process.env.ANDROID_TEST_SCREENSHOTS ?? 'tmp/android-link-faults';
mkdirSync(shots, { recursive: true });
const PATIENCE = 90_000;

const shell = (command) =>
  execFileSync('adb', [...(serial ? ['-s', serial] : []), 'shell', command], {
    encoding: 'utf8',
  }).trim();
const pid = () => shell(`pidof ${pkg} || true`);
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const until = async (what, check, timeout = PATIENCE) => {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await Promise.resolve()
      .then(check)
      .catch(() => undefined);
    if (value) return value;
    if (Date.now() > end) throw new Error(`${what}: not in ${timeout} ms`);
    await sleep(500);
  }
};
const log = (...parts) => console.log(new Date().toISOString(), ...parts);

const phones = await androidDevices(android);
const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
assert.ok(phone, 'no Android device');

const attach = async () => {
  const current = await until("the app's process", () => Number(pid()));
  const found = await until("the app's page", () =>
    phone
      .webViews()
      .filter((view) => view.pkg() === pkg && view.pid() === current)
      .at(-1)
      ?.page()
  );
  await until('the app', () =>
    found.evaluate(
      () =>
        document.readyState === 'complete' && document.querySelector('#root')?.childElementCount > 0
    )
  );
  return found;
};

/** Signs `account` in through the backend, on a connection of its own. */
const signIn = (page, account) => rawSignIn(page, homeserver, account);

/** Keep dropping every retry until the process restarts. */
const arm = (page, fault) =>
  page.evaluate((which) => {
    const w = /** @type {any} */ (window);
    const real = w.ipc;
    if (which === 'd' || which === 'e') {
      w.ipc = {
        postMessage(data) {
          if (data.includes('plugin:dirac-host-tauri|send')) return undefined;
          return real.postMessage(data);
        },
      };
    }
    if (which !== 'd') {
      const plain = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        if (!String(input instanceof Request ? input.url : input).includes('/link/take'))
          return plain(input, init);
        if (which === 'b') return new Response(null, { status: 503 });
        throw new TypeError('Failed to fetch');
      };
    }
  }, fault);

const look = (page) =>
  page.evaluate(() => {
    const composer = document.querySelector('[data-testid="room-composer"]');
    const text = composer?.innerText ?? '';
    return {
      hash: decodeURIComponent(window.location.hash),
      timeline: !!document.querySelector('[data-testid="timeline"]'),
      canSend: text.includes('Send a message'),
      draftOnly: text.includes('Write a draft'),
      // The room's own messages, which show also with a draft in the composer.
      messages:
        document.querySelector('[data-testid="timeline"]')?.textContent?.includes(' line ') ??
        false,
      banner: document.body.innerText.includes('has not loaded yet'),
      roomRows: document.querySelectorAll('[data-room-id]').length,
      faultDone: /** @type {any} */ (window).__linkFault?.done ?? false,
    };
  });

/** What Copy the diagnostics copies, with the developer tools on. */
const copyDiagnostics = async (page) => {
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.__copied = undefined;
    navigator.clipboard.writeText = async (text) => {
      w.__copied = text;
    };
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  // On a phone the rail is behind the room: from Home.
  await page.evaluate(() => {
    window.location.hash = '#/home/';
  });
  await sleep(1_500);
  await openSettings(page, 'Developer Tools', { timeout: 20_000 });
  await button('Copy the diagnostics').click({ timeout: 20_000 });
  const text = await until('the copied diagnostics', () =>
    page.evaluate(() => /** @type {any} */ (window).__copied)
  );
  return text;
};

// Rooms: one to start in, one per fault. Room (b) has long messages, so the
// first page of its timeline goes as one batch well over 8 KB.
const [mine, other] = await Promise.all(accounts.slice(0, 2).map((one) => device(homeserver, one)));
const FAULTS = (process.env.LINK_ONLY ?? 'a,b,d,e').split(',');
const names = ['Start', ...FAULTS.flatMap((f) => [`Fault ${f}`, `Then ${f}`])];
const rooms = {};
for (const name of names) {
  const roomId = await mine.createRoom({ name, preset: 'private_chat', invite: [other.userId] });
  await other.join(roomId);
  const long = name === 'Fault b';
  for (let n = 0; n < (long ? 40 : 6); n += 1) {
    await other.send(
      roomId,
      long ? `${name} line ${n} ${'word '.repeat(120)}` : `${name} line ${n}`
    );
  }
  rooms[name] = roomId;
}
log('rooms made:', names.join(', '));

shell(`pm clear ${pkg}`);
shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS || true`);
const start = async (fresh) => {
  if (!fresh) {
    shell(`am force-stop ${pkg}`);
    await sleep(1_000);
  }
  // On screen: an app started behind a dark or locked screen is not resumed.
  shell('input keyevent KEYCODE_WAKEUP');
  shell('wm dismiss-keyguard');
  shell(`am start -n ${pkg}/.MainActivity`);
  const found = await attach();
  log('resumed:', shell('dumpsys activity activities | grep topResumedActivity || true').trim());
  return found;
};
let page = await start(true);
await page.evaluate(() => {
  const stored = JSON.parse(localStorage.getItem('settings') ?? '{}');
  localStorage.setItem('settings', JSON.stringify({ ...stored, developerTools: true }));
});
await signIn(page, accounts[0]);
await page.reload();
await page.locator('[data-room-id]').first().waitFor({ timeout: PATIENCE });
const later = page.getByRole('button', { name: /Later|Not now|Skip/ });
if (
  await later
    .first()
    .isVisible()
    .catch(() => false)
)
  await later.first().click();

const open = (roomId) =>
  page.evaluate((id) => {
    window.location.hash = `#/home/${encodeURIComponent(id)}/`;
  }, roomId);
const loaded = async (roomId, ms) =>
  until(
    'the room',
    async () => {
      const seen = await look(page);
      return seen.hash.includes(roomId) && seen.timeline && seen.canSend ? seen : undefined;
    },
    ms
  );

await open(rooms.Start);
await loaded(rooms.Start, PATIENCE);
log('signed in, the first room is open');

const results = {};

const board = () => page.getByTestId('upload-board');
const MANY = 20_000_000;
/**
 * Where the app may read what is put there for it, on every Android. Each run
 * has its own: what one left that was broken off may be another user's.
 */
const PICKS = `/data/local/tmp/dirac-picks-${Date.now()}`;
shell('rm -rf /data/local/tmp/dirac-picks* 2>/dev/null || true');
/** Attaches files on the phone's disk, as its file picker hands them to the page. */
const pick = async (files) => {
  shell(`mkdir -p ${PICKS}`);
  for (const [name, bytes] of files) await phone.push(bytes, `${PICKS}/${name}`);
  shell(`chmod -R a+rX ${PICKS}`);
  const cdp = await page.context().newCDPSession(page);
  const { result } = await cdp.send('Runtime.evaluate', {
    expression: `window.picker = Object.assign(document.createElement('input'), { type: 'file', multiple: true })`,
  });
  await cdp.send('DOM.setFileInputFiles', {
    objectId: result.objectId,
    files: files.map(([name]) => `${PICKS}/${name}`),
  });
  await cdp.detach();
  await page.locator('[data-testid="room-composer"] [contenteditable="true"]').evaluate((box) => {
    const given = new DataTransfer();
    for (const file of /** @type {any} */ (window).picker.files) given.items.add(file);
    box.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: given, bubbles: true, cancelable: true })
    );
  });
  for (const [name] of files) await board().getByText(name).waitFor({ timeout: 60_000 });
};
/** Shares a file to the room `room` as another app does. */
const share = async (room, name, bytes) => {
  const isPicture = name.endsWith('.png');
  const path = `/sdcard/${isPicture ? 'Pictures' : 'Download'}/${name}`;
  const media = `content://media/external/${isPicture ? 'images/media' : 'file'}`;
  await phone.push(bytes, path);
  shell(`am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${path}`);
  const id = await until(
    `${name} in the media store`,
    () =>
      /_id=(\d+)/.exec(
        shell(`content query --uri ${media} --projection _id --where "_display_name='${name}'"`)
      )?.[1]
  );
  const uri = `${media}/${id}`;
  const type = isPicture ? 'image/png' : 'application/octet-stream';
  shell(
    `am start -a android.intent.action.SEND -d ${uri} -t ${type} --eu android.intent.extra.STREAM ${uri} --grant-read-uri-permission -p ${pkg}`
  );
  await page.getByText('Share', { exact: true }).first().waitFor({ timeout: 30_000 });
  await page.getByText(room, { exact: true }).last().click();
  await board().getByText(name).waitFor({ timeout: 60_000 });
  shell(`rm ${path}`);
};
/** Attaches all four in the room `name`: their bytes by their names. */
const giveFiles = async (name, fault) => {
  const at = `${fault}-${Date.now()}`;
  /** @type {[string, Buffer][]} */
  const picked = [
    [`picked-${at}.txt`, Buffer.from('picked in the app')],
    [`picked-many-${at}.bin`, randomBytes(MANY)],
  ];
  /** @type {[string, Buffer][]} */
  const shared = [
    [`shared-${at}.png`, png(60, [30, 90, 160])],
    [`shared-many-${at}.bin`, randomBytes(MANY)],
  ];
  await pick(picked);
  for (const [file, bytes] of shared) await share(name, file, bytes);
  return new Map([...picked, ...shared]);
};
/** Whether all are on the board, the shared picture drawn from the app's copy. */
const hasFiles = async (files) => {
  for (const name of files.keys()) if ((await board().getByText(name).count()) === 0) return false;
  return board()
    .getByTestId('upload-card-preview')
    .evaluateAll((all) => all.some((img) => img.complete && img.naturalWidth === 60));
};
/** What the other account got of each file. */
const arrived = async (files) => {
  const events = await other.latest(rooms.Start, 30);
  const said = [];
  for (const [name, bytes] of files) {
    const content = events.find(
      (event) => (event.content?.filename ?? event.content?.body) === name
    )?.content;
    if (!content) return undefined;
    const [, server, media] = /^mxc:\/\/([^/]+)\/(.+)$/.exec(content.url);
    const got = await other.downloadBytes(server, media);
    said.push([name, bytes.length, got.length, got.equals(bytes) ? 'whole' : 'OTHER BYTES']);
  }
  return said;
};

const VERDICT = { a: 'channel', b: 'channel', d: 'send', e: 'nothing' };
const banner = () => page.getByTestId('bridge-stopped');
for (const fault of FAULTS) {
  const roomId = rooms[`Fault ${fault}`];
  const thenId = rooms[`Then ${fault}`];
  const fine = await look(page).catch(() => undefined);
  if (!fine?.canSend) {
    page = await start(false);
    await page.locator('[data-room-id]').first().waitFor({ timeout: PATIENCE });
  }
  await open(rooms.Start);
  await loaded(rooms.Start, PATIENCE);
  const files = await giveFiles('Start', fault);
  await arm(page, fault);
  // The fault comes with a switch; one that holds up only what is sent
  // after it shows in the second room.
  const since = Date.now();
  let stuck = roomId;
  await open(roomId);
  const first = await loaded(roomId, 8_000).then(
    () => true,
    () => false
  );
  if (first) {
    stuck = thenId;
    await open(thenId);
  }
  await sleep(2_000);
  const draft = `kept through the restart ${fault} ${Date.now()}`;
  await page.locator('[data-testid="room-composer"] [contenteditable="true"]').click();
  await page.keyboard.type(draft);
  await banner().waitFor({ timeout: 90_000 });
  const bannerMs = Date.now() - since;
  await page.screenshot({ path: `${shots}/${fault}-banner.png` }).catch(() => undefined);
  // That sending fails as well is known 12 s after the first message sent. The
  // banner may show before that, where the app had heard nothing for a while.
  if (fault === 'e') await sleep(Math.max(0, since + 20_000 - Date.now()));
  const text = await copyDiagnostics(page);
  writeFileSync(`${shots}/${fault}-diagnostics.json`, text);
  const verdicts = [...String(text).matchAll(/"verdict":\s*"([a-z]+)"/g)].map((m) => m[1]);
  // Back from the settings to the stuck room, where the banner is.
  await page.keyboard.press('Escape').catch(() => undefined);
  await open(stuck);
  await banner().waitFor({ timeout: 20_000 });
  const before = pid();
  await banner().getByRole('button', { name: 'Restart' }).click();
  await until('a new process', () => (pid() && pid() !== before ? true : undefined), 30_000);
  page = await attach();
  await page.locator('[data-room-id]').first().waitFor({ timeout: PATIENCE });
  const restarted = Date.now();
  await open(stuck);
  const opened = await until(
    'the room after the restart',
    async () => {
      const seen = await look(page);
      return seen.hash.includes(stuck) && seen.messages && !seen.draftOnly ? seen : undefined;
    },
    30_000
  ).then(
    () => Date.now() - restarted,
    () => undefined
  );
  const kept = await page
    .locator('[data-testid="room-composer"]')
    .innerText()
    .then((shown) => shown.includes(draft))
    .catch(() => false);
  await page.screenshot({ path: `${shots}/${fault}-after.png` }).catch(() => undefined);
  // The files wait where they were attached, and can be sent.
  await open(rooms.Start);
  const filesKept = await until('the files', () => hasFiles(files), 30_000).catch(() => false);
  await page.screenshot({ path: `${shots}/${fault}-files.png` }).catch(() => undefined);
  if (filesKept) {
    await page.getByLabel('Send', { exact: true }).click();
  }
  const got = await until('the files at the other account', () => arrived(files), 120_000).catch(
    () => []
  );
  shell(`rm -r ${PICKS}`);
  const filesSent = got.length === files.size && got.every(([, , , how]) => how === 'whole');
  log('bytes sent and got:', JSON.stringify(got));
  const result = { bannerMs, verdict: verdicts.at(-1), opened, kept, filesKept, filesSent };
  results[fault] = result;
  log(`fault ${fault}:`, JSON.stringify(result));
}
console.log(JSON.stringify(results, null, 2));
writeFileSync(`${shots}/results.json`, JSON.stringify(results, null, 2));
const failed = Object.entries(results).filter(
  ([f, r]) => r.verdict !== VERDICT[f] || r.opened === undefined || !r.kept || !r.filesSent
);
console.log(
  failed.length === 0
    ? 'BRIDGE-RESTART: as expected'
    : `BRIDGE-RESTART: unexpected ${failed.map(([f]) => f)}`
);
process.exit(failed.length === 0 ? 0 : 1);
