// The desktop app makes a thumbnail of an encrypted picture sent without one,
// on each system in the worker that is confined there (`backend/thumbnails`).
// Against a real homeserver with throwaway accounts: the pre-fetch switched
// on in the settings, a friend's picture in an encrypted room, the thumbnail
// made of it on disk and in the timeline, nothing of it on disk in the clear,
// and no worker left. The app keeps its data as it does on this system,
// encrypted or not. Run with the app installed and its data folder fresh,
// through tauri-driver or, on Windows, EdgeDriver (`README.md`).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { device, png } from './support/homeserver.mjs';
import { desktopPlatform } from './support/desktopPlatform.mjs';
import { desktopSettings } from './support/desktopSettings.mjs';
import { sealedPicture } from './support/sealedPicture.mjs';
import { elementId, eventually, webdriver } from './support/webdriver.mjs';

const app = process.env.DIRAC_APP;
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const platform = desktopPlatform(process.env.DIRAC_APP_IDENTIFIER ?? 'chat.dirac.dev');
const onWindows = process.platform === 'win32';
if (!app || !homeserver || accounts.length < 2 || !platform.ready) {
  console.log(
    `skipped: DIRAC_APP, DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS and ${platform.needs} are needed`
  );
  process.exit(0);
}
const root = join(platform.appData, 'backend');
const shots = process.env.DESKTOP_TEST_SCREENSHOTS;
const PATIENCE = { timeout: 60_000 };
const wd = webdriver(process.env.WEBDRIVER_URL ?? 'http://127.0.0.1:4444');

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
const room = await me.createRoom({
  name: `Chart Room ${Math.random().toString(36).slice(2, 8)}`,
  preset: 'private_chat',
  invite: [friend.userId],
  initial_state: [
    { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
  ],
});
await friend.join(room);

/** @type {Awaited<ReturnType<typeof wd.session>> | undefined} */
let session;
const js = (script, ...args) => session.execute(script, ...args);
const exists = (css) => js('return !!document.querySelector(arguments[0])', css);
const waitFor = (css, options = PATIENCE) =>
  eventually(() => exists(css), { ...options, what: css });
const shot = async (name) => {
  if (!shots) return;
  writeFileSync(join(shots, `thumbnails-${name}.png`), await session.screenshot());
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
           !document.body.innerText.includes('Looking for the homeserver') && !document.querySelector('[aria-label="Looking for the homeserver…"]');`,
        homeserver,
        page
      ),
    { what: "the homeserver's login form" }
  );
  await typeInto('input[name="usernameInput"]', accounts[0].user);
  await typeInto('input[name="passwordInput"]', accounts[0].password);
  const [submit] = await session.find('button[type="submit"]');
  await session.click(submit);
  await waitFor(`[data-room-id="${room}"]`);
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

/** Whether a worker runs. */
const workerRuns = () => {
  if (onWindows) {
    return execFileSync('tasklist', ['/fi', 'imagename eq dirac-thumbnails.exe'], {
      encoding: 'utf8',
    }).includes('dirac-thumbnails.exe');
  }
  try {
    execFileSync('pgrep', ['-f', 'thumbnail-worker']);
    return true;
  } catch {
    return false;
  }
};

try {
  if (onWindows) {
    assert.ok(existsSync(join(dirname(app), 'dirac-thumbnails.exe')), 'the worker is installed');
  }
  session = await platform.start(wd, app);
  await signIn();
  const settings = desktopSettings({ js });
  await settings.open('Storage');
  await settings.set('prefetch', true);
  await settings.close();

  const picture = png(900, 'noise');
  const content = await sealedPicture(friend, picture, 900, 'chart.png');
  const posted = await friend.sendEvent(room, 'm.room.message', content);
  const files = join(root, 'media-prefetch/files');
  // The picture, and the thumbnail made of it.
  await eventually(() => walk(files).length >= 2 || undefined, {
    ...PATIENCE,
    what: 'a thumbnail made of the encrypted picture',
  });
  await js(
    `const link = document.querySelector('[data-room-id="' + arguments[0] + '"]');
     (link.querySelector('a, button') ?? link).click();`,
    room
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
  await shot('room');
  // Neither is a picture on disk, whether or not the app's data is encrypted.
  for (const file of walk(files)) {
    const bytes = readFileSync(file);
    assert.ok(!bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])), `${file}: a JPEG`);
    assert.ok(!bytes.includes(picture.subarray(0, 8)), `${file}: a PNG`);
  }
  await eventually(() => !workerRuns(), { ...PATIENCE, what: 'no worker to be left' });
  console.log('ok: the desktop app makes a thumbnail of an encrypted picture');
} catch (error) {
  await shot('failed').catch(() => undefined);
  throw error;
} finally {
  await session?.end().catch(() => undefined);
  platform.stop?.();
}
