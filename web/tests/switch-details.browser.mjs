// Keep the room-details stream cold while typing with a physical keyboard.
import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import {
  device,
  eventually,
  goOnUnverified,
  keepLinkPreviewsOff,
  signInsToAsk,
} from './support/homeserver.mjs';
import { installSwitchControls } from './support/switchControls.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account, peer] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
assert.ok(homeserver && account && peer, 'set a test homeserver and two test accounts');
const wait = { timeout: 60_000 };
const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'chromium');

try {
  const me = await device(homeserver, account);
  const friend = await device(homeserver, peer);
  await Promise.all(
    [false, true].map(async (phone) => {
      const width = phone ? 390 : 1440;
      const aName = `Slow Details A ${width}`;
      const bName = `Slow Details B ${width}`;
      const [a, b] = await Promise.all(
        [aName, bName].map((name) => me.createRoom({ name, preset: 'public_chat' }))
      );
      const marker = `Ready in ${aName}`;
      await me.send(a, marker);
      const context = await browser.newContext({
        viewport: { width, height: phone ? 844 : 900 },
        hasTouch: phone,
      });
      try {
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
        await context.addInitScript(installSwitchControls);
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await keepLinkPreviewsOff(page);
        await goOnUnverified(page);
        await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
        await page.locator('input[name="usernameInput"]').fill(account.user, wait);
        await page.locator('input[name="passwordInput"]').fill(account.password);
        await page.getByRole('button', { name: 'Sign In', exact: true }).click();
        // Where the other page gave the account its identity, this one is asked
        // to verify the device, seconds later and in the midst of the keys
        // typed below: that is over first.
        await page.getByTestId('account-tab').waitFor(wait);
        await eventually(async () => {
          await page.locator('body').click({ trial: true, timeout: 10_000 });
          return Object.keys(await signInsToAsk(page)).length === 0;
        }, wait);

        const editor = page.locator('[data-editable-name="RoomInput"]');
        const send = page.getByRole('button', { name: 'Send', exact: true });
        const attach = page.getByRole('button', { name: 'Attach', exact: true });
        const open = async (id, name, returnToList = true) => {
          if (phone && returnToList)
            await page.getByRole('button', { name: 'Back', exact: true }).click();
          await page.locator(`[data-room-id="${id}"]`).getByText(name, { exact: true }).click(wait);
          await page.getByTestId('room-title').getByText(name, { exact: true }).waitFor(wait);
        };
        const hold = (id) =>
          page.evaluate((key) => Reflect.get(window, 'switchHold')(key), `room:${id}`);
        const pending = (id) =>
          page.waitForFunction(
            (key) => Reflect.get(window, 'switchPending')(key),
            `room:${id}`,
            wait
          );
        const release = (id) =>
          page.evaluate((key) => Reflect.get(window, 'switchRelease')(key), `room:${id}`);
        const sends = () => page.evaluate(() => Reflect.get(window, 'switchSendRequests'));
        const typeAndEnter = async (text) => {
          await editor.waitFor(wait);
          // The box looks as in most rooms at first, and says only then that it waits.
          await eventually(() => send.isDisabled());
          await eventually(() => attach.isDisabled());
          await page.keyboard.type(text);
          await page.keyboard.press('Enter');
          assert.equal(await editor.innerText(), text);
        };

        await open(a, aName, false);
        await page.getByTestId('timeline').getByText(marker, { exact: true }).waitFor(wait);
        await editor.fill('Original A draft');
        await hold(b);
        await open(b, bName);
        await pending(b);
        await typeAndEnter('four');
        assert.deepEqual(await sends(), [], 'the early Enter issues no send to either room');

        // Leaving before details arrive saves the text in the room's ordinary draft.
        await open(a, aName);
        assert.equal(await editor.innerText(), 'Original A draft');
        await open(b, bName);
        await pending(b);
        assert.equal(await editor.innerText(), 'four');
        await eventually(() => attach.isDisabled());
        const pendingEditor = await editor.elementHandle();
        await release(b);
        await page.waitForFunction(
          () => {
            const button = document.querySelector('button[aria-label="Attach"]');
            return button && !button.hasAttribute('disabled');
          },
          undefined,
          wait
        );
        assert.equal(await pendingEditor.evaluate((element) => element.isConnected), true);
        assert.equal(await editor.innerText(), 'four');
        assert.deepEqual(await sends(), [], 'details arriving does not replay Enter');
        await editor.press('Enter');
        await eventually(
          async () => (await me.latest(b)).some((event) => event.content?.body === 'four'),
          wait
        );
        assert.deepEqual(await sends(), [b], 'the new Enter sends once, to B');
        assert.equal(
          (await me.latest(a)).filter((event) => event.content?.body === 'four').length,
          0
        );
        assert.equal(
          (await me.latest(b)).filter((event) => event.content?.body === 'four').length,
          1
        );
        await open(a, aName);
        assert.equal(await editor.innerText(), 'Original A draft');
        console.log(
          `${width} px: kept four characters and both drafts; only the new Enter sent to B`
        );

        if (!phone) {
          const name = 'Slow Details Read Only';
          const denied = await friend.createRoom({
            name,
            preset: 'public_chat',
            power_level_content_override: { events_default: 50 },
          });
          await me.join(denied);
          await hold(denied);
          await open(denied, name);
          await pending(denied);
          await typeAndEnter('kept');
          await release(denied);
          await page
            .getByText('You do not have permission to post in this room', { exact: true })
            .waitFor(wait);
          assert.equal(await editor.count(), 0);
          assert.deepEqual(await sends(), [b], 'the denied room issues no send');
          const levels = await friend.get(
            `/rooms/${encodeURIComponent(denied)}/state/m.room.power_levels/`
          );
          await friend.setState(denied, 'm.room.power_levels', '', {
            ...levels,
            events_default: 0,
          });
          await editor.waitFor(wait);
          assert.equal(await editor.innerText(), 'kept');
          assert.deepEqual(await sends(), [b], 'granting permission does not send the draft');
          console.log('Denied posting: restored the pending draft after permission was granted');
        }
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    })
  );
} finally {
  await browser.close();
}
