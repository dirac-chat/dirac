// What somebody writes right after a real sign-in is all there: the question
// that asks a new device to be verified opens by itself about ten seconds
// after it, and waits until they stop. It needs what the `app` suite needs.
import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, keepLinkPreviewsOff } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and a DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'chromium';
const PATIENCE = { timeout: 60_000 };
// The question waits for the state of a new device to settle.
const SETTLED_MS = 10_000;

const me = await device(homeserver, accounts[0]);
const room = await me.createRoom({ name: 'Harbor', preset: 'private_chat' });

const browser = await launchBackendBrowser(browserName);

/** A new device of the account, signed in as a person does. */
const signIn = async () => {
  const context = await browser.newContext();
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.locator(`[data-room-id="${room}"]`).first().waitFor(PATIENCE);
  return page;
};

try {
  // The first device of a new account is verified by itself, once it has made
  // the account's identity: the question is for the one after it.
  const first = await signIn();
  await eventually(async () => {
    const keys = await me.post('/keys/query', { device_keys: { [me.userId]: [] } });
    return !!keys.master_keys?.[me.userId] && !!keys.self_signing_keys?.[me.userId];
  }, PATIENCE);
  await first.context().close();

  const page = await signIn();
  const question = page.getByTestId('recovery-dialog');
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await page.locator(`[data-room-id="${room}"]`).first().locator('a').first().click(PATIENCE);
  await composer.click(PATIENCE);
  assert.equal(await question.count(), 0, 'the room is open before the question');

  let written = '';
  const write = async (text) => {
    await page.keyboard.type(text);
    written += text;
  };
  const end = Date.now() + SETTLED_MS + 8000;
  while (Date.now() < end) {
    await write('tide ');
    await page.waitForTimeout(400);
  }
  await write('out');
  assert.equal(await composer.innerText(), written, 'all that was typed is in the message box');
  assert.equal(await question.count(), 0, 'the question waits while somebody writes');
  console.log('ok  the question waits while somebody writes, and nothing typed is lost');

  await question.waitFor({ timeout: 10_000 });
  await page.keyboard.type('x ');
  await page.keyboard.press('Enter');
  assert.ok(await question.isVisible(), 'no key answers it');
  assert.equal(await composer.innerText(), written);
  console.log('ok  it opens once they stop, and no key answers it');

  await page.getByTestId('verify-later').click();
  await question.waitFor({ state: 'detached' });
  await write('!');
  await page.waitForFunction(
    (text) => document.querySelector('[data-editable-name="RoomInput"]')?.innerText === text,
    written
  );
  console.log('ok  writing goes on where it was');

  // Asked once: not again after a reload.
  await page.reload();
  await composer.waitFor(PATIENCE);
  await page.waitForTimeout(SETTLED_MS + 5000);
  assert.equal(await question.count(), 0, 'it is asked once');
  console.log(`typing-dialogs (${browserName}): passed`);
} finally {
  await browser.close();
}
