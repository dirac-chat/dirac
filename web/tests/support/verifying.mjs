// What the suites that verify devices by emoji share: browsers that sign in
// as devices with known IDs, and the steps of the verification's dialog.

import { eventually, keepLinkPreviewsOff, signInPrompt } from './homeserver.mjs';
import { pressSettled } from './pressAsItComes.mjs';

export const PATIENCE = { timeout: 60_000 };

/**
 * Devices in browsers of their own, which reach the homeserver at
 * `homeserver`. `signedIn` is given each one's session, `opened` its page.
 */
export const verifyingDevices = ({ browser, base, homeserver, account, signedIn, opened }) => {
  /** Gives the device that signs in from `context` its ID. */
  const signInAs = (context, deviceId) =>
    context.route(
      (url) => /\/_matrix\/client\/[^/]+\/login$/.test(url.pathname),
      async (route) => {
        if (route.request().method() !== 'POST') {
          await route.continue();
          return;
        }
        const response = await route.fetch({
          postData: { ...route.request().postDataJSON(), device_id: deviceId },
        });
        const session = await response.json();
        // Element goes on with the homeserver this names, past the proxy.
        delete session.well_known;
        signedIn(session);
        await route.fulfill({ response, json: session });
      }
    );

  /** A device with the ID given, of `account` unless another one is named. */
  const newDevice = async (deviceId, { camera = false, account: other = account } = {}) => {
    const context = await browser.newContext();
    if (camera) await context.grantPermissions(['camera'], { origin: base });
    // The routes below see the requests of a dedicated worker only.
    await context.addInitScript(() => {
      delete window.SharedWorker;
    });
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
    await signInAs(context, deviceId);
    const page = await context.newPage();
    await keepLinkPreviewsOff(page);
    opened(page);
    await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
    await page.locator('input[name="usernameInput"]').fill(other.user);
    await page.locator('input[name="passwordInput"]').fill(other.password);
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    return page;
  };

  return { signInAs, newDevice };
};

export const dialogOf = (page) => page.getByTestId('verification-dialog');
export const inPhase = (page, phase) =>
  page.locator(`[data-testid="verification-dialog"][data-phase="${phase}"]`);
// The last of them: "Close" is also the name of the dialog's own cross.
export const press = (page, name) =>
  pressSettled(dialogOf(page).getByRole('button', { name, exact: true }).last(), PATIENCE);
export const emojis = (page) => page.getByTestId('verification-emojis').innerText(PATIENCE);

/** The new device asks from its sign-in's prompt, and the first accepts. */
export const askFirst = async (from, first) => {
  await signInPrompt(from).getByRole('button', { name: 'Use Another Device' }).click(PATIENCE);
  await inPhase(from, 'requested').waitFor(PATIENCE);
  await eventually(async () => {
    const arrived = await inPhase(first, 'requested')
      .waitFor({ timeout: 8_000 })
      .then(
        () => true,
        () => false
      );
    // The first may not have heard of the new device yet.
    if (!arrived) await press(from, 'Ask Again');
    return arrived;
  }, PATIENCE);
  await press(first, 'Accept');
};
