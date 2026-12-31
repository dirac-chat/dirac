// The desktop app on Linux, with pictures and files that were copied in
// another program pasted into its message box, in a room and in a thread
// (support/desktopPaste.mjs). It needs what the `desktop`
// suite needs, on an X display or, with PASTE_KEYS and PASTE_COPIED, on a
// Wayland compositor; see the README.

import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkPastes, xKeys, xMenu } from './support/desktopPaste.mjs';
import { device } from './support/homeserver.mjs';
import { elementId, eventually, webdriver } from './support/webdriver.mjs';

const app = process.env.DIRAC_APP;
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account, peer] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!app || !homeserver || !account || !peer) {
  console.log('skipped: DIRAC_APP, DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are needed');
  process.exit(0);
}
const PATIENCE = { timeout: 60_000 };
const { PASTE_KEYS, PASTE_COPIED, XDOTOOL = 'xdotool', DESKTOP_TEST_SCREENSHOTS } = process.env;

const me = await device(homeserver, account);
const friend = await device(homeserver, peer);
const roomId = await me.createRoom({ name: 'Harbor', preset: 'public_chat' });
await friend.join(roomId);
await friend.send(roomId, 'show me the chart');

const session = await webdriver(process.env.WEBDRIVER_URL ?? 'http://127.0.0.1:4444').session({
  browserName: 'wry',
  'tauri:options': { application: app },
});
const js = (script, ...args) => session.execute(script, ...args);
const find = (css) =>
  eventually(async () => (await session.find(css))[0], { ...PATIENCE, what: css });
const click = (css) =>
  eventually(
    async () => {
      await session.click(await find(css));
      return true;
    },
    { ...PATIENCE, what: `clicking ${css}` }
  );
// The page may render the field again between finding it and typing.
const typeInto = async (css, text) => {
  try {
    await session.type(await find(css), text);
  } catch (error) {
    if (!String(error.message).includes('stale element reference')) throw error;
    await session.type(await find(css), text);
  }
};

const shot = async (name) => {
  if (!DESKTOP_TEST_SCREENSHOTS) return;
  const picture = await session.screenshot().catch(() => undefined);
  if (picture) writeFileSync(join(DESKTOP_TEST_SCREENSHOTS, `${name}.png`), picture);
};

try {
  await eventually(async () => /tauri/.test(await js('return location.origin')), {
    ...PATIENCE,
    what: "the app's page",
  });
  await find('input, button');
  await js('location.hash = arguments[0]', `#/login/${encodeURIComponent(homeserver)}/`);
  await typeInto('input[name="usernameInput"]', account.user);
  await typeInto('input[name="passwordInput"]', account.password);
  await click('button[type="submit"]');
  await find(`[data-room-id="${roomId}"]`);
  // A sign-in can ask to verify the device, and the room about previews.
  const settle = async () => {
    for (let look = 0; look < 12; look += 1) {
      // eslint-disable-next-line no-await-in-loop
      const later = await js(
        `return document.querySelector('[data-testid="verify-later"]') ??
          Array.from(document.querySelectorAll('button')).find((b) => b.innerText.trim() === 'Keep off') ?? null`
      );
      // eslint-disable-next-line no-await-in-loop
      if (later) await session.click(elementId(later)).catch(() => undefined);
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 500);
      });
    }
  };
  await settle();
  await click(`[data-room-id="${roomId}"]`);
  await find('[data-testid="timeline"] [data-item-id]');
  await settle();
  await checkPastes({
    js,
    click,
    typeInto,
    press: PASTE_KEYS
      ? (keys) => {
          execFileSync(PASTE_KEYS, [keys], { stdio: 'inherit' });
        }
      : xKeys(XDOTOOL),
    copied: PASTE_COPIED
      ? () => {
          execFileSync(PASTE_COPIED, { stdio: 'inherit' });
        }
      : undefined,
    friend,
    roomId,
    thread: true,
    shot,
    menu: PASTE_KEYS ? undefined : xMenu(XDOTOOL),
  });
  console.log('desktop paste: ok');
} catch (error) {
  console.error(error.stack ?? error);
  await shot('paste-failure');
  process.exitCode = 1;
} finally {
  await session.end().catch(() => undefined);
}
process.exit();
