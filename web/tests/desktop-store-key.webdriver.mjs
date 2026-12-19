// The desktop app's store key, end to end, on Linux and Windows: the data
// folder an earlier build kept in the clear, the app without a Secret Service
// (it goes on in the clear and says so; Linux only), the same folder encrypted
// in place once there is a secret store, with the app killed in the middle of that at moments
// that fall where they fall, then a full session after which nothing the
// account holds is found in the clear under the app's folders, and last the
// key deleted from the keyring: the app says the data cannot be opened,
// keeps it, and sets it aside only when asked.
//
// It needs what the desktop suite needs (`DIRAC_APP`, tauri-driver on
// `WEBDRIVER_URL`, an X display, a private D-Bus session bus, the homeserver
// and two accounts), fresh XDG folders, and gnome-keyring-daemon and
// secret-tool, with no Secret Service started on the bus before it (it
// starts gnome-keyring itself). `DIRAC_OLD_APP`, a build of an earlier
// version, makes the first data folder; without it the app under test does.
// On Windows the suite runs in `desktop-smoke.yml`, on an installed app:
// `DIRAC_UPDATE`, an installer, is installed over `DIRAC_APP` once the first
// folder is made.
// `DESKTOP_LARGE_MB` runs another test instead: the first folder is filled up
// to about that size, as an account with much kept has it, then encrypted
// with one kill in the middle, timed, with what the window shows meanwhile.
// `DESKTOP_TIMINGS` writes the cold starts and room openings it measured
// there as JSON.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  cpSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { device, png } from './support/homeserver.mjs';
import { desktopPlatform, installOver } from './support/desktopPlatform.mjs';
import { prefetchSettings } from './support/prefetchSettings.mjs';
import { scrubber } from './support/scrub.mjs';
import { sealedPicture } from './support/sealedPicture.mjs';
import { elementId, eventually, webdriver } from './support/webdriver.mjs';

const app = process.env.DIRAC_APP;
const oldApp = process.env.DIRAC_OLD_APP;
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const update = process.env.DIRAC_UPDATE;
const largeMb = Number(process.env.DESKTOP_LARGE_MB ?? 0);
const identifier = process.env.DIRAC_APP_IDENTIFIER ?? 'chat.dirac.dev';
const platform = desktopPlatform(identifier);
const onLinux = process.platform === 'linux';
if (!app || !homeserver || accounts.length < 2 || !platform.ready) {
  console.log(
    `skipped: DIRAC_APP, DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS and ${platform.needs} are needed`
  );
  process.exit(0);
}
const { appData, running } = platform;
const root = join(appData, 'backend');
const shots = process.env.DESKTOP_TEST_SCREENSHOTS;
const { scrub } = scrubber(homeserver);
const PATIENCE = { timeout: 60_000 };
const wd = webdriver(process.env.WEBDRIVER_URL ?? 'http://127.0.0.1:4444');

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
const tag = Math.random().toString(36).slice(2, 10);
// What the account holds that must never be on disk in the clear once the
// data is encrypted: long enough not to turn up by chance in random bytes.
const VAULT_NAME = `Harbor Ledger ${tag}`;
const OPEN_NAME = `Chart Room ${tag}`;
const SECRET_TEXTS = [
  `quartermaster tally ${tag} forty barrels`,
  `lighthouse keeper rota ${tag} night shift`,
  `open deck notice ${tag} tide at noon`,
];
// What an earlier version's user left in a composer.
const DRAFT = `half written ${tag} about the anchor chain`;
// A file the app sends: the page writes it down until the backend has it.
const FILE_NAME = `cargo-manifest-${tag}.txt`;
const FILE_TEXT = `sealed cargo manifest ${tag} nine crates`;
const vault = await me.createRoom({
  name: VAULT_NAME,
  preset: 'private_chat',
  invite: [friend.userId],
  initial_state: [
    { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
  ],
});
await friend.join(vault);
const open = await me.createRoom({ name: OPEN_NAME, preset: 'public_chat' });
await friend.join(open);
await friend.send(open, SECRET_TEXTS[2]);

/** @type {Awaited<ReturnType<typeof wd.session>> | undefined} */
let session;
const js = (script, ...args) => session.execute(script, ...args);
const exists = (css) => js('return !!document.querySelector(arguments[0])', css);
const waitFor = (css, options = PATIENCE) =>
  eventually(() => exists(css), { ...options, what: css });
const shot = async (name) => {
  if (!shots) return;
  writeFileSync(join(shots, `store-key-${name}.png`), await session.screenshot());
};
const typeInto = async (css, text) => {
  const [element] = await session.find(css);
  await session.type(element, text);
};
const clickText = async (css, text) => {
  const element = await eventually(
    () =>
      js(
        `return Array.from(document.querySelectorAll(arguments[0]))
           .find((el) => (el.innerText ?? '').trim() === arguments[1]) ?? null`,
        css,
        text
      ),
    { ...PATIENCE, what: `${css} showing ${text}` }
  );
  await session.click(elementId(element));
};
const began = Date.now();
/** Says where the suite is, and since when. */
const stage = (what) =>
  console.log(`store key: ${what} (after ${Math.round((Date.now() - began) / 1000)} s)`);
/** Ends the app's session and waits until no copy of it runs. */
const quit = async (binary = app) => {
  await session?.end().catch(() => undefined);
  session = undefined;
  await eventually(async () => !(await running(binary)), { ...PATIENCE, what: 'the app to quit' });
};
const start = async (binary = app) => {
  session = await platform.start(wd, binary);
  await eventually(() => js('return document.body ? true : null'), PATIENCE);
};

const devices = async () =>
  (await me.get('/devices')).devices.map((entry) => entry.device_id).sort();

// The test build's default homeserver may not answer: then the page has no
// name and password yet, only the server's field.
const loginPage = (what) =>
  eventually(
    () =>
      js(
        `return Array.from(document.querySelectorAll('label, p, span')).some(
           (el) => el.textContent.trim() === 'Homeserver')`
      ),
    { ...PATIENCE, what }
  );

const signIn = async () => {
  await loginPage('the login page');
  // The app may still go to its default homeserver's page after this: asked
  // for again until the form is this homeserver's.
  const page = `#/login/${encodeURIComponent(homeserver)}/`;
  await eventually(
    () =>
      js(
        `const [server, page] = arguments;
         const shown = Array.from(document.querySelectorAll('input, button'))
           .some((el) => el.value === server || el.textContent.trim() === server);
         if (!shown && location.hash !== page) location.hash = page;
         return shown && !!document.querySelector('input[name="usernameInput"]') &&
           !document.body.innerText.includes('Looking for homeserver') && !document.querySelector('[aria-label="Looking for homeserver"]');`,
        homeserver,
        page
      ),
    { what: "the homeserver's login form" }
  );
  await typeInto('input[name="usernameInput"]', accounts[0].user);
  await typeInto('input[name="passwordInput"]', accounts[0].password);
  const [submit] = await session.find('button[type="submit"]');
  await session.click(submit);
  await waitFor(`[data-room-id="${vault}"]`);
};

/** Opens `room` and waits for `text` in its timeline; answers how long it took. */
const openRoom = async (room, text) => {
  const ms = await session.executeAsync(
    `const [room, text, done] = arguments;
     const started = performance.now();
     const link = document.querySelector('[data-room-id="' + room + '"]');
     (link.querySelector('a, button') ?? link).click();
     const look = () => {
       const rows = document.querySelectorAll('[data-testid="timeline"] [data-item-id]');
       if (Array.from(rows).some((row) => row.innerText.includes(text))) {
         done(Math.round(performance.now() - started));
       } else if (performance.now() - started > 30000) {
         done(-1);
       } else {
         requestAnimationFrame(look);
       }
     };
     look();`,
    room,
    text
  );
  assert.ok(ms >= 0, `${text} did not show in the room`);
  return ms;
};

/** Sends a file in the open room, as a paste into the composer does. */
const sendFile = async (name, content) => {
  await js(
    `const files = new DataTransfer();
     files.items.add(new File([arguments[1]], arguments[0], { type: 'text/plain' }));
     const editor = document.querySelector('[data-editable-name="RoomInput"]');
     editor.focus();
     editor.dispatchEvent(
       new ClipboardEvent('paste', { clipboardData: files, bubbles: true, cancelable: true })
     );`,
    name,
    content
  );
  await waitFor('[data-testid="upload-board"]');
  await waitFor('button[aria-label="Send"][aria-disabled="false"]');
  await js(`document.querySelector('button[aria-label="Send"]').click()`);
  await eventually(
    () =>
      js(
        `return !document.querySelector('[data-testid="upload-board"]') &&
           Array.from(document.querySelectorAll('[data-testid="timeline"] [data-item-id]')).some(
             (row) => row.innerText.includes(arguments[0])
           )`,
        name
      ),
    { what: 'the file sent shows in the room' }
  );
};

/** How the About page says the data is kept. */
const encryptionShown = async () => {
  await js(`document.querySelector('[data-testid="account-tab"]')?.click()`);
  await clickText('button', 'About');
  const shown = await eventually(
    () =>
      js(
        `const el = document.querySelector('[data-testid="store-encryption"]');
         return el ? { state: el.dataset.state, text: el.innerText } : null`
      ),
    { ...PATIENCE, what: 'the line about the data on this device' }
  );
  // The close button of the settings page's header.
  await js(
    `const title = Array.from(document.querySelectorAll('header *')).find(
       (el) => el.childElementCount === 0 && el.textContent === 'About');
     const header = title && title.closest('header');
     const buttons = header ? header.querySelectorAll('button') : [];
     buttons[buttons.length - 1]?.click();`
  );
  await eventually(
    () => js(`return !document.querySelector('[data-testid="store-encryption"]') || null`),
    {
      ...PATIENCE,
      what: 'the settings to close',
    }
  );
  return shown;
};

const walk = (dir, files = []) => {
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, files);
    else if (entry.isFile()) files.push(path);
  }
  return files;
};
/** The files of `dir` with their sizes, but the lock: `/name size`. */
const listing = (dir) =>
  walk(dir)
    .map((file) => `${file.slice(dir.length).replaceAll('\\', '/')} ${statSync(file).size}`)
    .filter((line) => !line.includes('stores.lock'))
    .sort();
const SQLITE = Buffer.from('SQLite format 3\0');
const plainDatabases = () =>
  walk(root).filter((file) => {
    const bytes = Buffer.alloc(16);
    const opened = openSync(file, 'r');
    readSync(opened, bytes, 0, 16, 0);
    closeSync(opened);
    return bytes.equals(SQLITE);
  });
const marker = () =>
  existsSync(join(root, 'store-key.json'))
    ? JSON.parse(readFileSync(join(root, 'store-key.json'), 'utf8'))
    : undefined;

/** Files under `dirs` that hold one of `secrets` in the clear. */
const inTheClear = (dirs, secrets) => {
  const found = [];
  for (const file of dirs.flatMap((dir) => walk(dir))) {
    let bytes;
    try {
      bytes = readFileSync(file);
    } catch {
      // WebKit's processes outlive the app by a moment and remove their
      // journals; on Windows the app's end is waited for with the webview's.
      if (!onLinux) found.push(`${file}: cannot be read`);
      continue;
    }
    for (const secret of secrets) {
      if (bytes.includes(Buffer.from(secret))) found.push(`${file}: ${scrub(secret)}`);
      // WebKit keeps local storage as UTF-16.
      else if (bytes.includes(Buffer.from(secret, 'utf16le')))
        found.push(`${file}: ${scrub(secret)} (UTF-16)`);
    }
  }
  return found;
};

const timings = { old: { start: [], open: [] }, new: { start: [], open: [] } };
/** Cold starts of `binary` on the data there is, each to its room list, and room openings. */
const measure = async (binary, into, runs = 5) => {
  for (let i = 0; i < runs; i += 1) {
    const started = Date.now();
    // eslint-disable-next-line no-await-in-loop
    await start(binary);
    // eslint-disable-next-line no-await-in-loop
    await waitFor(`[data-room-id="${vault}"]`);
    into.start.push(Date.now() - started);
    // eslint-disable-next-line no-await-in-loop
    into.open.push(await openRoom(open, SECRET_TEXTS[2]));
    // eslint-disable-next-line no-await-in-loop
    await quit(binary);
  }
};

/** @type {import('node:child_process').ChildProcess | undefined} */
let keyring;
const startKeyring = () => {
  // A login keyring made and unlocked with a throwaway password, on this
  // session bus; the app finds it as any desktop's.
  keyring = spawn(
    'gnome-keyring-daemon',
    ['--foreground', '--unlock', '--components=secrets', '--replace'],
    { stdio: ['pipe', 'ignore', 'ignore'] }
  );
  keyring.stdin.end('throwaway-test-password');
};
const SESSION_COLLECTION = '/org/freedesktop/secrets/collection/session';
const LOGIN_COLLECTION = '/org/freedesktop/secrets/collection/login';
/** Points the Secret Service's `default` alias, where new keys go, at `collection`. */
const setDefaultKeyring = (collection) => {
  execFileSync('gdbus', [
    'call',
    '--session',
    '--dest',
    'org.freedesktop.secrets',
    '--object-path',
    '/org/freedesktop/secrets',
    '--method',
    'org.freedesktop.Secret.Service.SetAlias',
    'default',
    collection,
  ]);
};
/** On Linux a Secret Service may be missing, or forget at logout. */
const withoutSecretStore = async () => {
  // 2. No Secret Service: the app goes on in the clear, says so, and
  // changes nothing.
  assert.equal(platform.keyKept(), false, 'a key is in a keyring before the suite started one');
  await start();
  await waitFor(`[data-room-id="${vault}"]`);
  const plain = await encryptionShown();
  assert.equal(plain.state, 'plain', JSON.stringify(plain));
  await shot('2-not-encrypted');
  await quit();
  assert.ok(plainDatabases().length >= 4, 'the data stays as it was');
  assert.equal(marker()?.keyed ?? false, false);
  const keyFiles = walk(appData)
    .map((file) => file.slice(appData.length))
    // WebKit's own salt for media keys (EME) is not ours.
    .filter(
      (file) => /key/i.test(file) && !file.endsWith('.json') && !file.startsWith('/mediakeys/')
    );
  assert.deepEqual(keyFiles, [], 'no key file was written');

  // A Secret Service runs.
  startKeyring();
  await eventually(
    () => {
      try {
        execFileSync('secret-tool', ['search', '--all', 'service', 'none']);
        return true;
      } catch {
        return undefined;
      }
    },
    { ...PATIENCE, what: 'the keyring to answer' }
  );

  // 2b. A Secret Service whose default keyring is the session one, which
  // forgets at logout: the app keeps no key there, stays in the clear and
  // says why.
  setDefaultKeyring(SESSION_COLLECTION);
  await start();
  await waitFor(`[data-room-id="${vault}"]`);
  const forgetful = await encryptionShown();
  assert.equal(forgetful.state, 'plain', JSON.stringify(forgetful));
  assert.match(forgetful.text, /logout/);
  await shot('2b-session-keyring');
  await quit();
  assert.equal(platform.keyKept(), false, 'a key was kept in the session keyring');
  assert.equal(marker()?.keyed ?? false, false);
  assert.ok(plainDatabases().length >= 4, 'the data stays as it was');
  setDefaultKeyring(LOGIN_COLLECTION);
};

/** Fills the stores of the earlier build to `largeMb`: media mostly, then events. */
const fill = async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const add = (name, mb, size) => {
    const file = plainDatabases().find((path) => basename(path).includes(name));
    assert.ok(file, `no ${name} store among ${listing(root).join(', ')}`);
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE filling (id INTEGER PRIMARY KEY, name TEXT, bytes BLOB)');
    db.exec('CREATE INDEX filling_name ON filling (name)');
    const insert = db.prepare('INSERT INTO filling (name, bytes) VALUES (?, ?)');
    const rows = Math.round((mb * 1024 * 1024) / size);
    db.exec('BEGIN');
    for (let i = 0; i < rows; i += 1) {
      const bytes = randomBytes(size);
      insert.run(bytes.subarray(0, 16).toString('hex'), bytes);
    }
    db.exec('COMMIT');
    db.close();
  };
  add('media', largeMb * 0.8, 200_000);
  add('event-cache', largeMb * 0.2, 1_500);
};
const bytesKept = () => walk(root).reduce((sum, file) => sum + statSync(file).size, 0);
/** The conversion of a large folder. */
const large = async () => {
  if (onLinux) startKeyring();
  stage('fill the data folder');
  await fill();
  const bytes = bytesKept();
  console.log(`store key: the data folder holds ${Math.round(bytes / 1024 / 1024)} MiB`);
  stage('kill the app half way');
  const child = spawn(app, [], { stdio: 'ignore' });
  await eventually(() => bytesKept() > bytes * 1.4, {
    timeout: 600_000,
    what: 'half of the data to be copied',
  });
  child.kill('SIGKILL');
  await eventually(async () => !(await running(app)), { ...PATIENCE, what: 'the app to die' });
  assert.equal(marker()?.converting, true, 'the kill fell after the conversion');

  stage('encrypt the large folder');
  const signedIn = await devices();
  const starting = Date.now();
  await start();
  const opened = Date.now() - starting;
  const said = [];
  for (let i = 0; !(await exists(`[data-room-id="${vault}"]`)); i += 1) {
    assert.ok(Date.now() - starting < 900_000, 'the large folder was not encrypted in time');
    const text = scrub(await js('return document.body.innerText')).replaceAll(/\s+/g, ' ');
    if (said.at(-1)?.text !== text) {
      said.push({ text, ms: Date.now() - starting });
      await shot(`large-${said.length}`);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
  }
  console.log(
    `store key: the window opened after ${opened} ms, the rooms after ${Date.now() - starting} ms`
  );
  console.log(`store key: the window said meanwhile ${JSON.stringify(said)}`);
  assert.deepEqual(await devices(), signedIn, 'the session went on: no new sign-in');
  assert.equal(marker()?.converting, undefined);
  await openRoom(vault, SECRET_TEXTS[0]);
  await quit();
  assert.deepEqual(plainDatabases(), [], 'a database is still in the clear');
  await measure(app, timings.new, 3);
  console.log(`store key: starts with the large folder ${JSON.stringify(timings)}`);
};

const run = async () => {
  // 1. The data an earlier build keeps in the clear.
  const earlier = oldApp ?? (update ? app : undefined);
  const first = earlier ?? app;
  stage('sign in');
  await start(first);
  await signIn();
  await me.send(vault, 'warming the session');
  await friend.send(vault, SECRET_TEXTS[0]);
  await openRoom(vault, SECRET_TEXTS[0]);
  // A draft, written down once its room is left, and a setting.
  await waitFor('[data-editable-name="RoomInput"]');
  await typeInto('[data-editable-name="RoomInput"]', DRAFT);
  await openRoom(open, SECRET_TEXTS[2]);
  await eventually(
    () => js(`return JSON.stringify({ ...localStorage }).includes(arguments[0])`, DRAFT),
    {
      what: 'the draft to be written down',
    }
  );
  await js(
    `localStorage.setItem('settings',
       JSON.stringify({ ...JSON.parse(localStorage.getItem('settings') ?? '{}'), messageSpacing: '500' }))`
  );
  // A webview writes its storage to disk some seconds later.
  await new Promise((resolve) => {
    setTimeout(resolve, 10_000);
  });
  await shot('1-first-build');
  await quit(first);
  if (earlier) {
    await measure(earlier, timings.old);
    assert.ok(plainDatabases().length >= 4, 'the earlier build kept its stores in the clear');
    assert.equal(marker(), undefined);
  }
  if (largeMb) {
    if (update) await installOver(update, app);
    await large();
    return;
  }
  const signedIn = await devices();
  const copied = [appData, ...platform.snapshots];
  const copyOf = (dir) => `${dir}-plain-copy`;
  // WebKit's processes outlive the app by a moment and remove their journals:
  // a copy one of those went missing under is made again.
  await eventually(
    () => {
      copied.forEach((dir) => {
        rmSync(copyOf(dir), { recursive: true, force: true });
        cpSync(dir, copyOf(dir), { recursive: true });
      });
      return true;
    },
    { ...PATIENCE, what: 'the copy of the data folder' }
  );
  if (update) {
    stage('install the update');
    await installOver(update, app);
  }

  if (onLinux) await withoutSecretStore();

  // 3. There is a secret store: the folder is encrypted in place, the app
  // killed during that at moments that fall where they fall. Each start
  // after a kill finishes what was left.
  stage('kill the app while it encrypts');
  let cutShort = 0;
  for (const delay of platform.kills) {
    if (marker()?.keyed && !marker()?.converting) {
      // Done already: the next kill gets the data in the clear again, under
      // the same key.
      copied.forEach((dir) => {
        rmSync(dir, { recursive: true, force: true });
        cpSync(copyOf(dir), dir, { recursive: true });
      });
    }
    const child = spawn(app, [], { stdio: 'ignore' });
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, delay);
    });
    child.kill('SIGKILL');
    // eslint-disable-next-line no-await-in-loop
    await eventually(async () => !(await running(app)), { ...PATIENCE, what: 'the app to die' });
    if (marker()?.converting) cutShort += 1;
    // Every database is whole: in the clear as before, or encrypted.
    for (const file of walk(root)) {
      assert.ok(!file.endsWith('.encrypting') || marker()?.converting, `${file} is left over`);
    }
  }
  // The start after the last kill finishes what was left, whatever was done.
  const signedInAgain = async (what) => {
    const starting = Date.now();
    await start();
    await waitFor(`[data-room-id="${vault}"]`, { timeout: 120_000 });
    console.log(`store key: the start that ${what} took ${Date.now() - starting} ms`);
    assert.deepEqual(await devices(), signedIn, 'the session went on: no new sign-in');
    assert.equal(marker()?.keyed, true);
    assert.equal(marker()?.converting, undefined);
  };
  stage('finish what was left');
  await signedInAgain('finished after the kills');
  await openRoom(vault, SECRET_TEXTS[0]);
  await quit();
  assert.deepEqual(plainDatabases(), [], 'a database is still in the clear');
  // Once more from the beginning, and not cut short.
  copied.forEach((dir) => {
    rmSync(dir, { recursive: true, force: true });
    cpSync(copyOf(dir), dir, { recursive: true });
    rmSync(copyOf(dir), { recursive: true, force: true });
  });
  const plainBytes = walk(root).reduce((sum, file) => sum + statSync(file).size, 0);
  console.log(
    `store key: ${cutShort} of ${platform.kills.length} kills fell while the data was being encrypted`
  );
  assert.ok(platform.keyKept(), 'the key is in the secret store');

  await signedInAgain(`encrypted ${Math.round(plainBytes / 1024)} KiB`);
  const shown = await encryptionShown();
  assert.equal(shown.state, 'encrypted', JSON.stringify(shown));
  assert.match(shown.text, platform.store);
  await shot('3-encrypted');
  // What was there before is there, without a download: the friend's
  // message is read from the device's own stores while the homeserver is
  // asked for nothing older.
  await openRoom(vault, SECRET_TEXTS[0]);
  // So are the draft and the setting the webview kept.
  await eventually(
    () =>
      js(
        `return document.querySelector('[data-editable-name="RoomInput"]')?.innerText.includes(arguments[0])`,
        DRAFT
      ),
    { what: 'the draft from before the update' }
  );
  assert.equal(
    await js(`return JSON.parse(localStorage.getItem('settings')).messageSpacing`),
    '500'
  );

  // 4. A full session on the encrypted data, then nothing in the clear.
  stage('use the encrypted data');
  await friend.send(vault, SECRET_TEXTS[1]);
  await openRoom(vault, SECRET_TEXTS[1]);
  await sendFile(FILE_NAME, FILE_TEXT);
  // Neither the pictures nor what is being sent is in the webview's own
  // databases, files in the clear.
  const databases = await session.executeAsync(
    `const done = arguments[0];
     indexedDB.databases().then((all) => done(all.map(({ name }) => name)));`
  );
  assert.deepEqual(
    databases.filter((name) =>
      ['dirac-submissions', 'dirac-avatar-media', 'dirac-pack-media'].includes(name)
    ),
    []
  );
  assert.ok(existsSync(join(root, 'page', 'submissions.sqlite3')), 'the backend keeps it');

  // With the data encrypted, the pre-fetch makes a thumbnail of an encrypted
  // picture sent without one: the app itself, started as the worker that
  // shuts itself in. The room shows that, and it is on disk encrypted.
  // Windows has a worker of its own: `desktop-thumbnails.webdriver.mjs`.
  if (onLinux) {
    stage('make a thumbnail');
    const settings = prefetchSettings({ js, clickText });
    await settings.open();
    await settings.set(true);
    await settings.close();
    const picture = png(900, 'noise');
    const posted = await friend.sendEvent(
      open,
      'm.room.message',
      await sealedPicture(friend, picture, 900, 'chart.png')
    );
    const keptFiles = () => walk(join(root, 'media-prefetch/files'));
    // The picture, and the thumbnail made of it.
    await eventually(() => keptFiles().length >= 2 || undefined, {
      ...PATIENCE,
      what: 'a thumbnail made of the encrypted picture',
    });
    await js(
      `const link = document.querySelector('[data-room-id="' + arguments[0] + '"]');
       (link.querySelector('a, button') ?? link).click();`,
      open
    );
    const width = await eventually(
      () =>
        js(
          `const img = document.querySelector('[data-message-id="' + arguments[0] + '"] img');
           return img && img.complete && img.naturalWidth > 0 ? img.naturalWidth : null;`,
          posted
        ),
      { ...PATIENCE, what: 'the encrypted picture in its room' }
    );
    assert.equal(width, 600, 'the room shows the thumbnail made of the picture');
    await shot('4-made-thumbnail');
    for (const file of keptFiles()) {
      const bytes = readFileSync(file);
      assert.ok(!bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])), file);
      assert.ok(!bytes.includes(picture.subarray(0, 24)), file);
    }
    await eventually(async () => !(await running('thumbnail-worker')), {
      ...PATIENCE,
      what: 'no worker to be left',
    });
    await settings.open();
    await settings.set(false);
    await settings.close();
    console.log('ok: the desktop app makes a thumbnail of an encrypted picture');
  }
  await quit();
  // Windows lets nobody read them while the app has them open.
  assert.deepEqual(plainDatabases(), [], 'a database is still in the clear');
  stage('measure the starts');
  await measure(app, timings.new);
  // Synapse's access tokens start with this, whatever device holds them.
  const localpart = me.userId.slice(1).split(':')[0];
  const synapseToken = `syt_${Buffer.from(localpart).toString('base64').replace(/=+$/, '')}_`;
  const secrets = [
    VAULT_NAME,
    OPEN_NAME,
    ...SECRET_TEXTS,
    DRAFT,
    FILE_NAME,
    FILE_TEXT,
    me.userId,
    friend.userId,
    synapseToken,
  ];
  const backendFound = inTheClear([root], secrets);
  assert.deepEqual(backendFound, [], 'the backend keeps something in the clear');
  const elsewhere = inTheClear(
    [appData, ...platform.webviewData].filter((dir) => existsSync(dir)),
    secrets
  ).filter((line) => !line.startsWith(root));
  // The page's own storage is kept by the backend too (`pageStorage.ts`):
  // what the webview keeps holds nothing of the account.
  assert.deepEqual(elsewhere, [], "the webview's folders keep account data in the clear");
  if (!onLinux) {
    // WebView2 keeps what the page deletes in its files: they were deleted.
    ['webview-cleared', 'webview-databases-cleared'].forEach((flag) =>
      assert.ok(existsSync(join(root, 'page', flag)), `${flag}: the webview's old files went`)
    );
  }
  assert.ok(
    !walk(root).some((file) => file.endsWith('.encrypting') || file.endsWith('-plain')),
    'a copy is left over'
  );

  // 5. The key is gone from the secret store: the app says so, keeps the data,
  // and sets it aside only when asked; a sign-in follows.
  const before = listing(root);
  stage('delete the key');
  platform.deleteKey();
  await start();
  await waitFor('[data-testid="backend-load-error"]');
  assert.ok(
    await js(`return document.body.innerText.includes('Saved Data Cannot Be Opened')`),
    'the page says the data cannot be opened'
  );
  // It names what answered for the key, and the folder.
  const said = await js(`return document.body.innerText`);
  assert.match(said, platform.lostStore, 'the secret store that answered is named');
  assert.ok(said.includes(root), 'the data folder is named');
  await shot('5-key-lost');
  await clickText('button', 'Try Again');
  await waitFor('[data-testid="backend-load-error"]');
  assert.deepEqual(listing(root), before, 'the data was changed while it could not be opened');
  assert.equal(platform.keyKept(), false, 'no key was made over the data');
  // Moving the data asks first, and Cancel moves nothing.
  await clickText('button', 'Sign In Again');
  await waitFor('[data-testid="store-key-confirm"]');
  await clickText('button', 'Cancel');
  await waitFor('[data-testid="store-key-set-aside"]');
  assert.equal(
    readdirSync(appData).filter((name) => name.startsWith('backend-unreadable-')).length,
    0,
    'nothing moved before the user confirmed'
  );
  await clickText('button', 'Sign In Again');
  await waitFor('[data-testid="store-key-confirm"]');
  await shot('5-confirm');
  await clickText('button', 'Move the Data and Sign In Again');
  await loginPage('the login page after setting the data aside');
  const aside = readdirSync(appData).filter((name) => name.startsWith('backend-unreadable-'));
  assert.equal(aside.length, 1, `set aside: ${aside}`);
  // All but the pre-fetched media, a cache that begins anew.
  const moved = new Set(listing(join(appData, aside[0])));
  assert.deepEqual(
    before.filter((line) => !line.startsWith('/media-prefetch/') && !moved.has(line)),
    [],
    'set aside, not deleted'
  );
  stage('sign in again');
  await signIn();
  const again = await encryptionShown();
  assert.equal(again.state, 'encrypted');
  await shot('5-signed-in-again');
  stage('quit');
  await quit();

  if (process.env.DESKTOP_TIMINGS) {
    writeFileSync(process.env.DESKTOP_TIMINGS, JSON.stringify(timings, null, 2));
  }
  const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
  console.log(
    `store key timings (median ms): ${JSON.stringify({
      old: { start: median(timings.old.start), open: median(timings.old.open) },
      new: { start: median(timings.new.start), open: median(timings.new.open) },
      all: timings,
    })}`
  );
};

try {
  await run();
  console.log('desktop store key suite: ok');
} catch (error) {
  console.error(scrub(String(error?.stack ?? error)));
  console.error(`the marker: ${JSON.stringify(marker())}`);
  if (session) await shot('failure').catch(() => undefined);
  process.exitCode = 1;
} finally {
  await session?.end().catch(() => undefined);
  platform.stop?.();
  keyring?.kill();
}
