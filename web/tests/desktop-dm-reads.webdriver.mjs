// The desktop app with a direct chat open at its newest message: every
// message that comes is read at once, seen by the friend who wrote it, and
// leaves nothing unread. The chat is the one of the `dm-reads` suite. It
// needs what the `desktop` suite needs; see the README.

import assert from 'node:assert/strict';
import { directChat, readsWhileOpen } from './support/dmReads.mjs';
import { elementId, eventually, webdriver } from './support/webdriver.mjs';

const app = process.env.DIRAC_APP;
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account, peer] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!app || !homeserver || !account || !peer) {
  console.log('skipped: DIRAC_APP, DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are needed');
  process.exit(0);
}
/** From a message's sending until the friend sees it read, at most. */
const WITHIN = 3_000;
const PATIENCE = { timeout: 60_000 };

const chat = await directChat(homeserver, account, peer);
const session = await webdriver(process.env.WEBDRIVER_URL ?? 'http://127.0.0.1:4444').session({
  browserName: 'wry',
  'tauri:options': { application: app },
});
const js = (script, ...args) => session.execute(script, ...args);
const find = (css) =>
  eventually(async () => (await session.find(css))[0], { ...PATIENCE, what: css });
const click = async (css) =>
  eventually(
    async () => {
      await session.click(await find(css));
      return true;
    },
    { ...PATIENCE, what: `clicking ${css}` }
  );
const room = `[data-room-id="${chat.roomId}"]`;

try {
  await eventually(async () => /tauri/.test(await js('return location.origin')), {
    ...PATIENCE,
    what: "the app's page",
  });
  await find('input, button');
  await js('location.hash = arguments[0]', `#/login/${encodeURIComponent(homeserver)}/`);
  await session.type(await find('input[name="usernameInput"]'), account.user);
  await session.type(await find('input[name="passwordInput"]'), account.password);
  await click('button[type="submit"]');
  await find(room);
  // A sign-in can ask to verify the device, and the room about previews.
  const dismiss = async () => {
    const later = await js(
      `return document.querySelector('[data-testid="verify-later"]') ??
        Array.from(document.querySelectorAll('button')).find((b) => b.innerText.trim() === 'Keep off') ?? null`
    );
    if (later) await session.click(elementId(later)).catch(() => undefined);
  };
  const settle = async () => {
    for (let look = 0; look < 12; look += 1) {
      // eslint-disable-next-line no-await-in-loop
      await dismiss();
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 500);
      });
    }
  };
  await settle();
  await click(room);
  await find('[data-testid="timeline"] [data-item-id]');
  await settle();
  await click('[data-editable-name="RoomInput"]');
  console.log(
    `the window: ${JSON.stringify(
      await js('return { focus: document.hasFocus(), shown: document.visibilityState }')
    )}`
  );
  const faults = await readsWhileOpen(chat, {
    within: WITHIN,
    unread: () =>
      js('return !!document.querySelector(arguments[0])', `${room} [data-testid="unread-badge"]`),
  });
  assert.deepEqual(faults, []);
  console.log('PASS the desktop app reads an open direct chat at once');
} finally {
  await session.end().catch(() => undefined);
}
process.exit(0);
