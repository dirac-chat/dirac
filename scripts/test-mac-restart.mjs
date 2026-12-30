// A Dirac that the user keeps in the Dock restarts, by itself and for an
// update, against macOS itself: it comes back once, under the icon it had,
// and gets no second one beside it.
//
//   node scripts/test-mac-restart.mjs <the test app, "Dirac Dev.app">
//
// The app is a build with src-tauri/tauri.update-test.conf.json, which takes
// the update's address and key from its environment. Its page need not be the
// web client: without one its questions come in macOS' own boxes. It rewrites
// the Dock of whoever runs it, so it runs only on a throwaway Mac (CI).

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startUpdateFeed } from '../web/tests/support/updateFeed.mjs';

const NAME = 'Dirac Dev';
const IDENTIFIER = 'chat.dirac.dev';
const NEXT = '99.0.0';

const built = process.argv[2] && resolve(process.argv[2]);
if (!built || process.platform !== 'darwin' || !process.env.CI) {
  console.error('node scripts/test-mac-restart.mjs <Dirac Dev.app>, on a throwaway Mac (CI)');
  process.exit(2);
}

const work = mkdtempSync(join(tmpdir(), 'dirac-restart-'));
const shots = process.env.DESKTOP_TEST_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });
// The user's own folder for apps, with a space in the name as well.
const app = join(homedir(), 'Applications', `${NAME}.app`);
const settings = join(homedir(), 'Library/Application Support', IDENTIFIER);
const script = fileURLToPath(new URL('mac-dock.jxa.js', import.meta.url));

const sleep = (ms) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });
const run = (program, ...args) => execFileSync(program, args, { encoding: 'utf8' }).trim();
const tried = (program, ...args) => spawnSync(program, args, { encoding: 'utf8' });
const dock = (...args) => run('osascript', '-l', 'JavaScript', script, NAME, ...args);
const eventually = async (what, look, within = 60_000) => {
  const end = Date.now() + within;
  let last;
  while (Date.now() < end) {
    try {
      const seen = await look();
      if (seen) return seen;
    } catch (error) {
      last = error;
    }
    await sleep(250);
  }
  throw new Error(`in vain: ${what}${last ? ` (${last.message})` : ''}`);
};

const pids = () =>
  tried('pgrep', '-f', `${NAME}.app/Contents/MacOS/`).stdout.split('\n').filter(Boolean);
const version = () =>
  run('plutil', '-extract', 'CFBundleShortVersionString', 'raw', join(app, 'Contents/Info.plist'));
/** The app's icons in the Dock: whether each stands for a running app. */
const icons = () =>
  JSON.parse(dock('list'))
    .filter(({ name }) => name === NAME)
    .map(({ running }) => running);
const windows = () => JSON.parse(dock('front')).windows;
const inFront = () => JSON.parse(dock('front')).front;
let taken = 0;
const picture = (name) => {
  taken += 1;
  if (shots) tried('screencapture', '-x', join(shots, `${taken}-${name}.png`));
};

const keepInDock = async () => {
  // With a bookmark, as the Dock notes an app that is dragged there.
  const book = run(
    'osascript',
    '-l',
    'JavaScript',
    '-e',
    `ObjC.import('Foundation');
     $.NSURL.fileURLWithPath(${JSON.stringify(app)})
       .bookmarkDataWithOptionsIncludingResourceValuesForKeysRelativeToURLError(0, $(), $(), null)
       .base64EncodedStringWithOptions(0).js`
  );
  assert.ok(book, 'no bookmark');
  const address = encodeURI(`file://${app}/`);
  run(
    'defaults',
    'write',
    'com.apple.dock',
    'persistent-apps',
    '-array',
    `<dict><key>tile-type</key><string>file-tile</string><key>tile-data</key><dict>
      <key>book</key><data>${book}</data>
      <key>bundle-identifier</key><string>${IDENTIFIER}</string>
      <key>file-data</key><dict><key>_CFURLString</key><string>${address}</string>
        <key>_CFURLStringType</key><integer>15</integer></dict>
      <key>file-label</key><string>${NAME}</string>
      <key>file-type</key><integer>41</integer></dict></dict>`
  );
  run('defaults', 'write', 'com.apple.dock', 'recent-apps', '-array');
  run('killall', 'Dock');
  await eventually('its icon in the Dock', () => icons().length === 1);
};

const quit = async () => {
  for (const pid of pids()) tried('kill', pid);
  await eventually('the end of the app', () => pids().length === 0);
  await eventually('a Dock that knows', () => icons().join() === 'false');
};

const feed = await startUpdateFeed(
  await (async () => {
    // The update is the app itself under a later version.
    const next = join(work, `${NAME}.app`);
    run('ditto', built, next);
    const plist = join(next, 'Contents/Info.plist');
    run('plutil', '-replace', 'CFBundleShortVersionString', '-string', NEXT, plist);
    run('codesign', '--force', '--preserve-metadata=entitlements', '--sign', '-', next);
    const packed = join(work, 'update.tar.gz');
    execFileSync('tar', ['-czf', packed, '-C', work, `${NAME}.app`], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    return readFileSync(packed);
  })()
);

const start = async (proxyUrl, ...args) => {
  mkdirSync(settings, { recursive: true });
  writeFileSync(
    join(settings, 'desktop-settings.json'),
    JSON.stringify({
      closeToTrayEnabled: true,
      closeWarningSeen: true,
      closeToTrayToastSeen: true,
      proxyUrl,
    })
  );
  const env = {
    DIRAC_TEST_UPDATE_FEED: feed.url,
    DIRAC_TEST_UPDATE_KEY: feed.key,
    DIRAC_TEST_UPDATE_EVERY_SECS: '3600',
  };
  const given = Object.entries(env).flatMap(([name, value]) => ['--env', `${name}=${value}`]);
  run('open', ...given, app, '--args', ...args);
  await eventually('its window', () => windows() > 0);
  await sleep(3_000);
  assert.deepEqual(icons(), [true], 'started from its place it has its own icon');
  assert.equal(pids().length, 1);
};

/** Has `restart` restart the app, and looks how it came back. */
const comesBack = async (what, restart, away = false) => {
  const [before] = pids();
  picture(`${what}-before`);
  await restart(before);
  const after = await eventually(`${what}: the app is back`, () => {
    const now = pids();
    return now.length === 1 && now[0] !== before && now[0];
  });
  if (!away) await eventually(`${what}: its window`, () => windows() > 0);
  // An icon too many stays: by now it is there.
  await sleep(5_000);
  picture(what);
  assert.deepEqual(icons(), [!away], `${what}: its icons in the Dock, and whether each runs`);
  assert.deepEqual(pids(), [after], `${what}: it runs once`);
  assert.equal(windows() > 0, !away, `${what}: its window`);
  const front = inFront();
  assert.equal(front.startsWith('Dirac'), !away, `${what}: in front is ${front}`);
  console.log(`ok: ${what} (in front: ${front})`);
  return after;
};
const chooseRestart = () => dock('tray', 'Disable Proxy and Restart');
const NOWHERE = 'http://127.0.0.1:9';

try {
  mkdirSync(join(homedir(), 'Applications'), { recursive: true });
  rmSync(app, { recursive: true, force: true });
  run('ditto', built, app);
  await keepInDock();

  await start(NOWHERE, '--kept', 'two words');
  const pid = await comesBack('a restart', chooseRestart);
  assert.match(run('ps', '-o', 'args=', '-p', pid), /--kept two words$/, 'its arguments');
  await quit();

  await start(NOWHERE);
  dock('tray', 'Hide to Menu Bar');
  await eventually('a window that is away', () => windows() === 0);
  await comesBack('a restart while it is in the menu bar', chooseRestart, true);
  await quit();

  await start(NOWHERE);
  run('open', '-a', 'TextEdit');
  await eventually('another app in front', () => inFront() === 'TextEdit');
  await comesBack('a restart behind another app', chooseRestart);
  await quit();

  // The other app gets the front as this one ends, and must give it back.
  await start(NOWHERE);
  assert.match(inFront(), /^Dirac/);
  await comesBack('a restart in front of another app', chooseRestart);
  await quit();

  feed.offer = NEXT;
  await start(null);
  await comesBack('an update', async (before) => {
    // Without a page that answers, it is asked in macOS' own box, and so is
    // what the restart may lose.
    // The item says which update there is once the app has looked by itself.
    await eventually('the item in the menu', () =>
      ['Install Update', 'Check for Updates'].some(
        (title) => tried('osascript', '-l', 'JavaScript', script, NAME, 'menu', title).status === 0
      )
    );
    await eventually('the question about the update', async () => {
      await sleep(2_000);
      return dock('button', 'Install');
    });
    await eventually('the restart', () => {
      if (version() !== NEXT) return false;
      return pids()[0] !== before || dock('button', 'Restart anyway');
    });
  });
  assert.equal(version(), NEXT);
  await quit();
  run('killall', 'TextEdit');
  console.log('mac-restart: ok');
} catch (error) {
  picture('failed');
  for (const what of ['list', 'front']) {
    console.error(tried('osascript', '-l', 'JavaScript', script, NAME, what).stdout);
  }
  console.error(pids());
  throw error;
} finally {
  await feed.stop();
  for (const pid of pids()) tried('kill', pid);
  rmSync(work, { recursive: true, force: true });
}
