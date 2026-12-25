// The Android app with a direct chat open at its newest message: every
// message that comes is read at once, seen by the friend who wrote it, and
// leaves nothing unread, also after the app was in the background. The chat
// is the one of the `dm-reads` suite.
//
// It needs the test app (`chat.dirac.dev`, WebView debugging on) installed
// and started with fresh data on the device adb sees (ANDROID_SERIAL picks
// one), the homeserver reachable from it (`adb reverse`) and two accounts.
// ANDROID_TEST_SCREENSHOTS names a directory for a capture of a failure.

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { _android as android } from 'playwright-core';
import { directChat, friendsView, readsWhileOpen } from './support/dmReads.mjs';
import { goOnUnverified, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { androidDevices } from './support/androidDevice.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account, peer] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || !account || !peer) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const shots = process.env.ANDROID_TEST_SCREENSHOTS;
const PATIENCE = { timeout: 90_000 };
/** From a message's sending until the friend sees it read, at most. */
const WITHIN = 3_000;

const chat = await directChat(homeserver, account, peer);
const phones = await androidDevices(android);
const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
if (!phone) throw new Error(serial ? `no Android device ${serial}` : 'no Android device');
await phone.shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`).catch(() => undefined);
const page = await (await phone.webView({ pkg })).page();
// Attached early, it is the blank page the app's own replaces.
await page.waitForFunction(
  () => window.location.href !== 'about:blank' && document.readyState === 'complete',
  null,
  PATIENCE
);

const run = async () => {
  await goOnUnverified(page);
  await keepLinkPreviewsOff(page);
  await page.addLocatorHandler(
    page.getByText('When should pictures and videos load automatically?'),
    async () => {
      await page.getByRole('button', { name: 'Always', exact: true }).click();
    }
  );
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/login/${encodeURIComponent(homeserver)}/`);
  await page.waitForFunction(
    (hs) =>
      Array.from(document.querySelectorAll('input')).some((input) => input.value === hs) &&
      !document.body.innerText.includes('Looking for the homeserver') &&
      !document.querySelector('[aria-label="Looking for the homeserver…"]'),
    homeserver,
    PATIENCE
  );
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.getByTestId('home-tab').waitFor(PATIENCE);
  await sleep(5_000);
  await page.evaluate((id) => {
    window.location.hash = `#/home/${encodeURIComponent(id)}/`;
  }, chat.roomId);
  await page.getByTestId('timeline').locator('[data-item-id]').last().waitFor(PATIENCE);
  await sleep(5_000);
  await page.locator('[data-editable-name="RoomInput"]').click(PATIENCE);

  // On a phone the open chat covers the list: what is left unread is what the
  // homeserver still tells another device of the account to notify of.
  // Synapse keeps its answer to a first sync: each look asks another one.
  let look = 0;
  const unread = async () => {
    look += 1;
    const filter = encodeURIComponent(
      JSON.stringify({ room: { rooms: [chat.roomId], timeline: { limit: look } } })
    );
    const { rooms } = await chat.me.get(`/sync?filter=${filter}&timeout=0`);
    return (rooms?.join?.[chat.roomId]?.unread_notifications?.notification_count ?? 0) > 0;
  };
  const faults = await readsWhileOpen(chat, { within: WITHIN, unread });

  // In the background the chat is read by nobody, and read once it is back,
  // where it stays at the newest message while the keyboard opens again.
  for (let round = 0; round < 8; round += 1) {
    /* eslint-disable no-await-in-loop */
    await phone.shell('input keyevent KEYCODE_HOME');
    await sleep(2_000);
    const view = await friendsView(chat);
    const away = round % 2 ? undefined : await chat.write();
    if (away && (await view.readOf(away, { timeout: 4_000 }))) {
      faults.push(`away ${round}: read in the background`);
    }
    await phone.shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
    if (away && !(await view.readOf(away))) faults.push(`away ${round}: not read once back`);
    await view.close();
    await sleep(round < 4 ? 2_000 : 300);
    faults.push(
      ...(await readsWhileOpen(chat, { within: WITHIN, unread, rounds: 1 })).map(
        (fault) => `back ${round}: ${fault}`
      )
    );
    /* eslint-enable no-await-in-loop */
  }
  assert.deepEqual(faults, []);
  console.log('PASS the Android app reads an open direct chat at once');
};

await run().then(
  () => process.exit(0),
  async (error) => {
    console.error(error);
    console.error(await page.evaluate(() => `${window.location.href}\n${document.body.innerText}`));
    if (shots) writeFileSync(`${shots}/dm-reads-failed.png`, await phone.screenshot());
    process.exit(1);
  }
);
