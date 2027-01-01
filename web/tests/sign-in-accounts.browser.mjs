// Further accounts and other ways in, in the whole app on homeservers the page
// plays: Add Account over the open client, the same account twice, single
// sign-on in the page, in a window of its own and in the system's browser, a
// QR code, and signing in again once a session has ended.
import assert from 'node:assert/strict';
import { largestGap } from './support/mainView.mjs';
import { PASSWORD, ROBIN, WREN, eventually, refusal, signInSuite } from './support/signIn.mjs';
import { pressSettled } from './support/pressAsItComes.mjs';

const ONE = { id: 'one', name: 'Lantern' };
const servers = { 'example.org': { sso: [ONE] }, 'other.example': {} };
const HARBOR = '/home/!harbor:example.org';
const adding = `${HARBOR}?addAccount=1`;
const withRobin = { servers, signedIn: [ROBIN] };

const dialog = (view) => view.page.getByTestId('add-account');
const closed = (view) => dialog(view).waitFor({ state: 'detached' });
const title = (view) => view.page.getByTestId('room-title');

/** The accounts signed in, whatever login is still open. */
const signedIn = async (view) =>
  (await view.play('listed')).filter((one) => !one.startsWith('pending:')).sort();

const pick = (page, who) => page.getByRole('link', { name: `Continue as ${who}` }).click();

/** Starts single sign-on in its window. */
const signOnWindow = async (view) => {
  const [popup] = await Promise.all([
    view.context.waitForEvent('page'),
    dialog(view).getByRole('button', { name: 'Continue with Lantern' }).click(),
  ]);
  await popup.getByRole('heading', { name: 'Provider' }).waitFor();
  return popup;
};

/** The page's clock goes on by so many minutes at once. */
const later = (page, minutes) =>
  page.evaluate((ms) => {
    const now = Date.now.bind(Date);
    Date.now = () => now() + ms;
  }, minutes * 60_000);

await signInSuite((check) => {
  check(
    'adding an account goes on as the window gets wide, in a box as high as it needs',
    { at: HARBOR, start: withRobin, screen: { viewport: { width: 700, height: 900 } } },
    async (view) => {
      const { page } = view;
      await view.open(adding);
      await view.username.fill('wren');
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.waitForTimeout(400);
      assert.equal(await view.username.inputValue(), 'wren');
      await eventually(async () => (await largestGap(view.username)) < 60, true, 'no empty space');
      await view.logIn('wren');
      await closed(view);
      await eventually(() => signedIn(view), [ROBIN, WREN]);
    }
  );

  check(
    'a second account is added while the first runs',
    { at: HARBOR, start: withRobin },
    async (view) => {
      const { page } = view;
      const draft = page.locator('[data-editable-name="RoomInput"]');
      await draft.click();
      await page.keyboard.type('Half a thought');
      await view.link('Add Account').click();
      await dialog(view).waitFor();
      await eventually(() => view.at(), `${adding}&addAccountServer=example.org`);
      // Left again: the page is as it was.
      await view.username.fill('wren');
      // The first Escape only leaves the field that was typed in.
      await page.keyboard.press('Escape');
      assert.equal(await view.username.inputValue(), 'wren');
      await page.keyboard.press('Escape');
      await closed(view);
      await eventually(() => view.at(), HARBOR);
      assert.equal((await draft.innerText()).trim(), 'Half a thought');
      await page.goForward();
      await page.waitForTimeout(300);
      assert.equal(await dialog(view).count(), 0, 'what was given up does not open again');
      await view.open(adding);
      await view.logIn('wren', 'horse');
      await eventually(() => view.alerts(), ['Incorrect username or password.']);
      await view.logIn('wren');
      await closed(view);
      await eventually(() => signedIn(view), [ROBIN, WREN]);
      await eventually(() => view.at(), '/home/');
      await view.inside();
    }
  );

  check(
    'an account that is signed in already is gone to, not added again',
    { at: adding, start: { servers, signedIn: [ROBIN, WREN] } },
    async (view) => {
      const { page } = view;
      await dialog(view).waitFor();
      await view.logIn('robin');
      await closed(view);
      await view.text(`${ROBIN} is already signed in.`).waitFor();
      await view.button('OK').click();
      await eventually(() => view.at(), HARBOR);
      assert.deepEqual(await signedIn(view), [ROBIN, WREN]);
      await view.open(adding);
      await view.logIn('wren');
      await closed(view);
      await view.text(`Switched to ${WREN}, which was already signed in.`).waitFor();
      await page.keyboard.press('Escape');
      await eventually(() => view.at(), '/home/');
      assert.deepEqual(await signedIn(view), [ROBIN, WREN]);
    }
  );

  check(
    'a login that is given up signs nobody in, however late it is answered',
    { at: HARBOR, start: withRobin },
    async (view) => {
      const { page } = view;
      await title(view).waitFor();
      const ways = {
        Cancel: () => view.button('Cancel').press('Enter'),
        Escape: () => page.keyboard.press('Escape'),
        Back: () => page.goBack(),
      };
      for (const [what, leave] of Object.entries(ways)) {
        await view.open(adding);
        await dialog(view).waitFor();
        await view.username.waitFor();
        await view.play('hold', 'auth.loginPassword');
        await view.logIn('wren');
        await page.getByRole('status', { name: 'Signing in' }).waitFor();
        await leave();
        await closed(view);
        await view.play('release', 'auth.loginPassword');
        await page.waitForTimeout(300);
        await eventually(() => signedIn(view), [ROBIN], what);
        await eventually(() => view.at(), HARBOR, what);
      }
      const removed = await view.asked('accounts.remove');
      assert.deepEqual(
        removed.map(({ reason }) => reason),
        removed.map(() => 'abandonedLogin')
      );
    }
  );

  check(
    'a sign-in on its way is given up with the mouse too',
    { at: HARBOR, start: withRobin },
    async (view) => {
      const { page } = view;
      await title(view).waitFor();
      await view.open(adding);
      await view.username.waitFor();
      await view.play('hold', 'auth.loginPassword');
      await view.logIn('wren');
      await page.getByRole('status', { name: 'Signing in' }).waitFor();
      // For another homeserver: what was typed stays.
      await view.button('Choose homeserver').click();
      await view.over.getByRole('button', { name: 'other.example', exact: true }).click();
      await eventually(() => view.button('Sign In').isEnabled(), true);
      assert.equal(await view.username.inputValue(), 'wren');
      assert.equal(await view.password.inputValue(), PASSWORD);
      await view.play('release', 'auth.loginPassword');
      await page.waitForTimeout(200);
      assert.deepEqual(await signedIn(view), [ROBIN]);
      // And altogether.
      await view.link('Register').click();
      await view.confirm.waitFor();
      await view.username.fill('fern');
      await view.password.fill('long enough');
      await view.confirm.fill('long enough');
      await view.play('hold', 'auth.register');
      await view.button('Register').click();
      await page.getByRole('status', { name: 'Creating your account' }).waitFor();
      await view.button('Cancel').click();
      await closed(view);
      await view.play('release', 'auth.register');
      await page.waitForTimeout(200);
      await eventually(() => signedIn(view), [ROBIN]);
      assert.equal(await view.at(), HARBOR);
    }
  );

  check(
    'a password and a registration say when their sign-in ended meanwhile, and are not sent',
    { at: adding, start: withRobin },
    async (view) => {
      const ended = ['This form is no longer active. Close it and choose Add Account again.'];
      await view.username.waitFor();
      const slots = (await view.play('listed')).filter((one) => one.startsWith('pending:'));
      assert.ok(slots.length > 0);
      for (const slot of slots) await view.play('clean', slot);
      await view.logIn('wren');
      await eventually(() => view.alerts(), ended);
      assert.deepEqual(await view.asked('auth.loginPassword'), []);
      await view.link('Register').click();
      await view.confirm.waitFor();
      await view.username.fill('fern');
      await view.password.fill('long enough');
      await view.confirm.fill('long enough');
      await view.button('Register').click();
      await eventually(() => view.alerts(), ended);
      assert.deepEqual(await view.asked('auth.register'), []);
      assert.deepEqual(await signedIn(view), [ROBIN]);
      // As it says: the next one goes through.
      await view.button('Cancel').click();
      await closed(view);
      await view.open(adding);
      await view.logIn('wren');
      await closed(view);
      await eventually(() => signedIn(view), [ROBIN, WREN]);
    }
  );

  check(
    'one way in at a time, and a sign-on counts again once a password was refused',
    {
      at: adding,
      start: {
        servers: { 'example.org': { sso: [ONE], qrLogin: { show: true } } },
        signedIn: [ROBIN],
      },
    },
    async (view) => {
      const { page } = view;
      const start = view.button('Continue with Lantern');
      const code = view.button('Sign In with QR Code');
      const usable = () =>
        Promise.all([view.button('Sign In'), start, code].map((one) => one.isEnabled()));
      await eventually(usable, [true, true, true]);
      const popup = await signOnWindow(view);
      await view.play('hold', 'auth.loginPassword');
      await view.logIn('wren', 'horse');
      await eventually(usable, [false, false, false]);
      // Cancel, the homeserver and the other pages stay within reach.
      for (const one of [view.button('Cancel'), view.server, view.link('Register')]) {
        await one.click({ trial: true });
      }
      // The sign-on begun before comes back, and waits for the answer.
      await pick(popup, 'Wren');
      await page.waitForTimeout(200);
      assert.deepEqual(await view.alerts(), []);
      assert.deepEqual(await view.asked('auth.loginToken'), []);
      await view.play('hold', 'auth.loginToken');
      await view.play('release', 'auth.loginPassword');
      await eventually(async () => (await view.asked('auth.loginToken')).length, 1);
      await eventually(usable, [false, false, false]);
      await view.username.press('Enter');
      await view.play('release', 'auth.loginToken');
      await closed(view);
      await eventually(() => signedIn(view), [ROBIN, WREN]);
      assert.equal((await view.asked('auth.loginPassword')).length, 1);
    }
  );

  check(
    'an account that still starts is given up by another homeserver or page',
    { at: HARBOR, start: withRobin },
    async (view) => {
      const { page } = view;
      const other = async () => {
        await view.server.fill('other.example');
        await view.server.press('Enter');
      };
      await title(view).waitFor();
      for (const leave of [other, () => view.link('Register').click()]) {
        await view.open(adding);
        await view.username.waitFor();
        await view.play('hold', 'started');
        const before = (await view.asked('accounts.remove')).length;
        await view.logIn('wren');
        await page.getByRole('status', { name: 'Signing in' }).waitFor();
        await page.waitForTimeout(200);
        await leave();
        await eventually(async () => (await view.asked('accounts.remove')).length, before + 1);
        await view.play('release', 'started');
        await page.waitForTimeout(300);
        assert.deepEqual(await signedIn(view), [ROBIN]);
        assert.deepEqual(await view.alerts(), []);
        await dialog(view).waitFor();
        await view.button('Cancel').click();
        await closed(view);
      }
      // The next one, of the same account, opens.
      await view.open(adding);
      await view.username.waitFor();
      await view.play('hold', 'started');
      await view.logIn('wren');
      await page.waitForTimeout(200);
      await other();
      await eventually(() => view.button('Sign In').isEnabled(), true);
      await view.play('release', 'started');
      await view.logIn('wren');
      await closed(view);
      await eventually(() => signedIn(view), [ROBIN, WREN]);
      await eventually(() => view.at(), '/home/');
    }
  );

  check(
    'a single sign-on or a QR code on its way is given up with the mouse too',
    {
      at: HARBOR,
      start: {
        servers: { 'example.org': { sso: [ONE], qrLogin: { show: true } } },
        signedIn: [ROBIN],
      },
    },
    async (view) => {
      const { page } = view;
      const waiting = page.getByRole('status', { name: 'Signing in' });
      await title(view).waitFor();
      await view.open(adding);
      await view.play('hold', 'auth.loginToken');
      await pick(await signOnWindow(view), 'Wren');
      await waiting.waitFor();
      await view.button('Cancel').click();
      await closed(view);
      await view.play('release', 'auth.loginToken');
      await page.waitForTimeout(200);
      await eventually(() => signedIn(view), [ROBIN]);
      // An account that a code signed in, still starting.
      await view.open(adding);
      await view.play('hold', 'started');
      await view.play('signOnAs', WREN);
      await view.button('Sign In with QR Code').click();
      await waiting.waitFor();
      await view.button('Cancel').click();
      await closed(view);
      await view.play('release', 'started');
      await page.waitForTimeout(200);
      await eventually(() => signedIn(view), [ROBIN]);
      assert.equal(await view.at(), HARBOR);
      const removed = await view.asked('accounts.remove');
      assert.deepEqual(
        removed.map(({ reason }) => reason),
        ['abandonedLogin', 'abandonedLogin']
      );
    }
  );

  check(
    'an account that is listed before its sign-in is answered goes with Cancel',
    { at: HARBOR, start: { ...withRobin, servers: { 'example.org': { sso: [ONE] } } } },
    async (view) => {
      await title(view).waitFor();
      await view.open(adding);
      await view.play('hold', 'answered');
      await pick(await signOnWindow(view), 'Wren');
      await eventually(() => signedIn(view), [ROBIN, WREN]);
      await view.button('Cancel').click();
      await closed(view);
      await eventually(() => signedIn(view), [ROBIN]);
      await view.play('release', 'answered');
      await view.page.waitForTimeout(200);
      assert.deepEqual(await signedIn(view), [ROBIN]);
      assert.equal(await view.at(), HARBOR);
      assert.equal((await view.asked('accounts.remove')).length, 1);
    }
  );

  check(
    'an account that was opened in another tab stays with Cancel',
    { at: HARBOR, start: { ...withRobin, servers: { 'example.org': { sso: [ONE] } } } },
    async (view) => {
      await title(view).waitFor();
      await view.open(adding);
      await view.play('hold', 'answered');
      await pick(await signOnWindow(view), 'Wren');
      await eventually(() => signedIn(view), [ROBIN, WREN]);
      // As the backend answers for one that is not the attempt's any more.
      await view.play('refuse', 'accounts.remove', { code: 'conflict', message: 'Not removed.' });
      await view.button('Cancel').click();
      await closed(view);
      await view.play('release', 'answered');
      await view.play('allow', 'accounts.remove');
      // Longer than a removal that failed waits to be tried again.
      await view.page.waitForTimeout(3_000);
      assert.deepEqual(await signedIn(view), [ROBIN, WREN]);
      assert.equal((await view.asked('accounts.remove')).length, 1);
      assert.equal(await view.at(), HARBOR);
    }
  );

  check(
    'an account that Cancel could not remove goes once it can',
    { at: HARBOR, start: { ...withRobin, servers: { 'example.org': { sso: [ONE] } } } },
    async (view) => {
      await title(view).waitFor();
      await view.open(adding);
      await view.play('hold', 'answered');
      await pick(await signOnWindow(view), 'Wren');
      await eventually(() => signedIn(view), [ROBIN, WREN]);
      await view.play('refuse', 'accounts.remove', { code: 'internal', message: 'Not removed.' });
      await view.button('Cancel').click();
      await closed(view);
      await eventually(async () => (await view.asked('accounts.remove')).length, 1);
      await view.play('release', 'answered');
      assert.deepEqual(await signedIn(view), [ROBIN, WREN]);
      assert.deepEqual(await view.alerts(), []);
      await view.play('allow', 'accounts.remove');
      await eventually(() => signedIn(view), [ROBIN]);
      assert.equal(await view.at(), HARBOR);
    }
  );

  check(
    'Cancel counts until the dialog is gone',
    {
      at: HARBOR,
      start: withRobin,
      before: () => {
        // Pressed as the browser is about to go back over the dialog.
        const go = window.history.go.bind(window.history);
        window.history.go = (by) => {
          document
            .querySelector('[data-testid="add-account-dialog"] [aria-label="Cancel"]')
            .click();
          go(by);
        };
      },
    },
    async (view) => {
      await title(view).waitFor();
      await view.link('Add Account').click();
      await dialog(view).waitFor();
      await view.logIn('wren');
      await closed(view);
      await eventually(async () => (await view.asked('accounts.remove')).length, 1);
      await eventually(() => signedIn(view), [ROBIN]);
      await view.page.waitForTimeout(200);
      assert.equal(await view.at(), HARBOR);
      assert.deepEqual(await signedIn(view), [ROBIN]);
    }
  );

  check(
    'a QR code whose window is closed as it signs in signs nobody in, and the form goes on',
    {
      at: HARBOR,
      start: { ...withRobin, servers: { 'example.org': { qrLogin: { show: true } } } },
    },
    async (view) => {
      const window = view.page.getByTestId('qr-sign-in');
      await title(view).waitFor();
      await view.open(adding);
      await view.play('hold', 'answered');
      await view.play('signOnAs', WREN);
      await view.button('Sign In with QR Code').click();
      await eventually(() => signedIn(view), [ROBIN, WREN]);
      await window.getByRole('button', { name: 'Close', exact: true }).click();
      await window.waitFor({ state: 'detached' });
      await view.play('release', 'answered');
      await eventually(async () => (await view.asked('accounts.remove')).length, 1);
      await eventually(() => signedIn(view), [ROBIN]);
      await dialog(view).waitFor();
      await view.logIn('wren');
      await closed(view);
      await eventually(() => signedIn(view), [ROBIN, WREN]);
    }
  );

  check(
    'the pages of the dialog, and Back from each',
    { at: HARBOR, start: withRobin },
    async (view) => {
      const { page } = view;
      await title(view).waitFor();
      await view.open(adding);
      await view.link('Register').click();
      await view.confirm.waitFor();
      await view.username.fill('fern');
      await view.link('Sign In').click();
      await view.link('Forgot password?').click();
      await view.button('Reset Password').waitFor();
      await page.goBack();
      await view.button('Sign In').waitFor();
      await page.goBack();
      await view.confirm.waitFor();
      await view.username.fill('fern');
      await view.password.fill('long enough');
      await view.confirm.fill('long enough');
      await view.button('Register').click();
      await closed(view);
      await eventually(() => signedIn(view), ['@fern:example.org', ROBIN]);
      await eventually(() => view.at(), '/home/');
      await page.goBack();
      await title(view).filter({ hasText: 'Harbor Plans' }).waitFor();
      assert.equal(await dialog(view).count(), 0);
    }
  );

  check(
    'a reload with the dialog open keeps it, and the accounts',
    { at: adding, start: withRobin },
    async (view) => {
      await dialog(view).waitFor();
      await view.username.waitFor();
      await view.play('hold', 'auth.loginPassword');
      await view.logIn('wren');
      await view.page.getByRole('status', { name: 'Signing in' }).waitFor();
      await view.page.reload();
      await dialog(view).waitFor();
      await view.logIn('wren');
      await closed(view);
      await eventually(() => signedIn(view), [ROBIN, WREN]);
    }
  );

  check(
    'single sign-on in a window of its own leaves the page as it is',
    { at: adding, start: withRobin },
    async (view) => {
      const { page } = view;
      const popup = await signOnWindow(view);
      await view.username.fill('still here');
      await pick(popup, 'Wren');
      await closed(view);
      await eventually(() => signedIn(view), [ROBIN, WREN]);
      await eventually(() => popup.isClosed(), true);
      assert.equal(/token/i.test(page.url()), false);
      const [asked] = await view.asked('auth.loginToken');
      assert.equal(asked.token, 'token-wren');
    }
  );

  check(
    'single sign-on in its window waits as long as it takes',
    { at: adding, start: withRobin },
    async (view) => {
      const popup = await signOnWindow(view);
      await later(view.page, 26 * 60);
      await pick(popup, 'Wren');
      await closed(view);
      await eventually(() => signedIn(view), [ROBIN, WREN]);
    }
  );

  check(
    'another homeserver picked while its window is open keeps what was typed',
    { at: adding, start: withRobin },
    async (view) => {
      await view.username.fill('wren');
      await view.password.fill(PASSWORD);
      const popup = await signOnWindow(view);
      await view.server.fill('other.example');
      await view.server.press('Enter');
      await eventually(
        async () =>
          dialog(view)
            .getByRole('button', { name: /Lantern/ })
            .count(),
        0
      );
      await view.button('Sign In').waitFor();
      assert.equal(await view.username.inputValue(), 'wren');
      assert.equal(await view.password.inputValue(), PASSWORD);
      // That sign-on is over: it says so, and signs nobody in.
      if (!popup.isClosed()) await pick(popup, 'Wren').catch(() => undefined);
      await view.page.waitForTimeout(200);
      assert.deepEqual(await signedIn(view), [ROBIN]);
    }
  );

  check('a sign-on that cannot start says why', { at: adding, start: withRobin }, async (view) => {
    const { page } = view;
    const start = dialog(view).getByRole('button', { name: 'Continue with Lantern' });
    await start.waitFor();
    await page.evaluate(() => {
      window.open = () => null;
    });
    await start.click();
    await page
      .getByText(
        'The sign-in window could not open. Allow pop-up windows for this site, then try again.'
      )
      .waitFor();
    await page.reload();
    await view.play('refuse', 'auth.ssoUrl', { code: 'network', message: 'No answer.' });
    await start.click();
    await eventually(() => view.alerts(), ['The sign-in could not start. No answer.']);
    await view.play('allow', 'auth.ssoUrl');
    const popup = await signOnWindow(view);
    await eventually(() => view.alerts(), []);
    await pick(popup, 'Wren');
    await closed(view);
  });

  check(
    'single sign-on through the page itself comes back signed in',
    { at: HARBOR, start: { servers } },
    async (view) => {
      const { page } = view;
      const start = view.button('Continue with Lantern');
      await start.click();
      await page.getByRole('heading', { name: 'Provider' }).waitFor();
      const back = new URL(new URL(page.url()).searchParams.get('redirectUrl'));
      assert.equal(back.origin, view.base);
      await pick(page, 'Robin');
      await title(view).filter({ hasText: 'Harbor Plans' }).waitFor();
      assert.equal(await view.at(), HARBOR);
      assert.equal(/token/i.test(page.url()), false);
      assert.deepEqual(await signedIn(view), [ROBIN]);
      await page.reload();
      await title(view).filter({ hasText: 'Harbor Plans' }).waitFor();
    }
  );

  check(
    'a sign-on shows that it starts, and nothing else is sent meanwhile',
    { start: { servers } },
    async (view) => {
      const { page } = view;
      const start = view.button('Continue with Lantern');
      const usable = () =>
        Promise.all([view.button('Sign In'), start].map((one) => one.isEnabled()));
      await eventually(usable, [true, true]);
      await view.play('hold', 'auth.ssoUrl');
      await start.focus();
      await page.keyboard.press('Enter');
      await eventually(() => start.getAttribute('aria-busy'), 'true');
      assert.deepEqual(await usable(), [false, false]);
      // One that cannot start leaves the page as it was.
      await view.play('refuse', 'auth.ssoUrl', { code: 'network', message: 'No answer.' });
      await view.play('release', 'auth.ssoUrl');
      await eventually(() => view.alerts(), ['The sign-in could not start. No answer.']);
      await eventually(usable, [true, true]);
      assert.equal(await start.getAttribute('aria-busy'), 'false');
      await eventually(() => view.focused(), 'Continue with Lantern');
      // Nor does it take one away from another page.
      await view.play('allow', 'auth.ssoUrl');
      await view.play('hold', 'auth.ssoUrl');
      await start.click();
      await eventually(() => start.getAttribute('aria-busy'), 'true');
      await view.link('Register').click();
      await view.confirm.waitFor();
      await view.play('release', 'auth.ssoUrl');
      await page.waitForTimeout(300);
      assert.equal(await view.at(), '/register/example.org');
      await view.link('Sign In').click();
      await start.click();
      await pick(page, 'Robin');
      await view.inside();
    }
  );

  check(
    'a sign-on that is left by Back can be begun again, or gone on with',
    { start: { servers } },
    async (view) => {
      const { page } = view;
      const start = view.button('Continue with Lantern');
      const provider = page.getByRole('heading', { name: 'Provider' });
      await start.click();
      await provider.waitFor();
      await page.goBack();
      await start.waitFor();
      await page.goForward();
      await provider.waitFor();
      await pick(page, 'Robin');
      await view.inside();
      assert.deepEqual(await signedIn(view), [ROBIN]);
    }
  );

  check(
    'what a sign-on is refused for is said, and it can be begun again',
    { start: { servers } },
    async (view) => {
      const { page } = view;
      const said = {
        Gone: 'This account has been deactivated.',
        nobody: 'Invalid login token.',
        untrusted: /^The homeserver's certificate was refused: this device does not trust it/,
        unencrypted: 'This server does not use a secure connection.',
      };
      for (const [who, words] of Object.entries(said)) {
        await view.button('Continue with Lantern').click();
        await pick(page, who);
        await page.getByText(words).waitFor();
        assert.equal(await view.at().then((at) => at.startsWith('/login/example.org')), true);
        await view.username.waitFor();
      }
      // One that this tab did not begin signs nobody in.
      await page.goto('about:blank');
      await page.goto(
        `${view.base}/?loginToken=token-robin#/login/example.org?ssoAttempt=somebody-elses`
      );
      await page
        .getByText(
          'This sign-in was not started in this tab, or it ended. Start it again to sign in here.'
        )
        .waitFor();
      assert.equal(/token-/.test(page.url()), false);
      assert.deepEqual(await view.asked('auth.loginToken'), []);
      await view.button('Continue with Lantern').click();
      await pick(page, 'Robin');
      await view.inside();
    }
  );

  check(
    'a sign-on signs in at the homeserver it was started for',
    { start: { servers } },
    async (view) => {
      const { page } = view;
      const message =
        'This sign-in was started at another homeserver. Start it again to sign in here.';
      await view.button('Continue with Lantern').click();
      await page.getByRole('heading', { name: 'Provider' }).waitFor();
      const back = new URL(new URL(page.url()).searchParams.get('redirectUrl'));
      back.searchParams.set('loginToken', 'token-robin');
      back.hash = back.hash.replace('example.org', 'other.example');
      await page.goto(back.toString());
      await page.getByText(message).waitFor();
      assert.equal(await view.at().then((at) => at.startsWith('/login/other.example')), true);
      assert.equal(/token-/.test(page.url()), false);
      assert.deepEqual(await view.asked('auth.loginToken'), []);
      await view.open('/login/example.org');
      await view.button('Continue with Lantern').click();
      await pick(page, 'Robin');
      await view.inside();
      assert.deepEqual(await signedIn(view), [ROBIN]);
    }
  );

  check(
    'in the app the system’s browser signs on, and the page stays',
    { start: { servers, capabilities: ['ssoLoopback'] } },
    async (view) => {
      const { page } = view;
      const start = view.button('Continue with Lantern');
      await view.play('refuse', 'auth.loginSso', { code: 'cancelled', message: 'Given up' });
      await start.click();
      await page.getByText('The sign-in in the browser did not finish. Try again.').waitFor();
      await view.play('allow', 'auth.loginSso');
      await view.play('hold', 'auth.loginSso');
      await start.click();
      await page.getByTestId('sso-in-browser').waitFor();
      assert.equal(await view.at(), '/login/example.org');
      await view.play('release', 'auth.loginSso');
      await view.inside();
      assert.deepEqual(await signedIn(view), [ROBIN]);
    }
  );

  check(
    'a password takes the place of a sign-on the browser is still out for',
    { start: { servers, capabilities: ['ssoLoopback'] } },
    async (view) => {
      const { page } = view;
      const out = page.getByTestId('sso-in-browser');
      await view.play('hold', 'auth.loginSso');
      await view.button('Continue with Lantern').click();
      await out.waitFor();
      await view.play('hold', 'auth.loginPassword');
      await view.logIn('wren');
      await page.getByRole('status', { name: 'Signing in' }).waitFor();
      // Until the password is accepted, the sign-on stands.
      assert.equal(await out.count(), 1);
      await view.play('release', 'auth.loginPassword');
      await view.inside();
      await view.play('release', 'auth.loginSso');
      await eventually(async () => (await view.asked('accounts.remove')).length, 1);
      await eventually(() => signedIn(view), [WREN]);
    }
  );

  check(
    'a sign-on the browser is still out for opens after a password was refused',
    { start: { servers, capabilities: ['ssoLoopback'] } },
    async (view) => {
      const out = view.page.getByTestId('sso-in-browser');
      await view.play('hold', 'auth.loginSso');
      await view.button('Continue with Lantern').click();
      await out.waitFor();
      await view.logIn('wren', 'horse');
      await eventually(() => view.alerts(), ['Incorrect username or password.']);
      assert.equal(await out.count(), 1);
      await view.play('release', 'auth.loginSso');
      await view.inside();
      assert.deepEqual(await view.asked('accounts.remove'), []);
      assert.deepEqual(await signedIn(view), [ROBIN]);
    }
  );

  check(
    'a QR code signs in, and can be left',
    { start: { servers: { 'example.org': { qrLogin: { show: true } } } } },
    async (view) => {
      const open = view.button('Sign In with QR Code');
      await view.play('hold', 'auth.loginQr');
      await open.click();
      await view.page.getByTestId('qr-sign-in').waitFor();
      await view.page.keyboard.press('Escape');
      await view.page.getByTestId('qr-sign-in').waitFor({ state: 'detached' });
      await eventually(async () => (await view.asked('auth.qrCancel')).length, 1);
      await open.click();
      await view.page.getByTestId('qr-sign-in').waitFor();
      await view.play('release', 'auth.loginQr');
      await view.inside();
      assert.deepEqual(await signedIn(view), [ROBIN]);
    }
  );

  check(
    'a session that ended is signed in to again, in its place',
    { at: HARBOR, start: { servers, signedIn: [ROBIN], ended: { [ROBIN]: 'loggedOut' } } },
    async (view) => {
      const { page } = view;
      await page
        .getByText(`You’ve been signed out of ${ROBIN} on this device. Sign in again to continue.`)
        .waitFor();
      await view.button('Sign In Again').click();
      await dialog(view).waitFor();
      assert.equal(await view.username.inputValue(), 'robin');
      // Nothing of the account goes before somebody signed in.
      await page.keyboard.press('Escape');
      await closed(view);
      await view.button('Sign In Again').click();
      await view.logIn('wren');
      await eventually(async () => (await view.alerts()).length, 1);
      assert.deepEqual(await signedIn(view), [ROBIN]);
      await view.logIn('robin');
      await closed(view);
      await title(view).filter({ hasText: 'Harbor Plans' }).waitFor();
      assert.deepEqual(await signedIn(view), [ROBIN]);
      assert.deepEqual(
        await view
          .asked('accounts.remove')
          .then((all) => all.every(({ reason }) => reason === 'abandonedLogin')),
        true
      );
    }
  );

  check(
    'signing in again keeps the name where the list writes its homeserver in capitals',
    {
      at: HARBOR,
      start: {
        servers,
        others: false,
        list: ['other.example', 'Example.org'],
        signedIn: [ROBIN],
        ended: { [ROBIN]: 'loggedOut' },
      },
    },
    async (view) => {
      await view.button('Sign In Again').click();
      await dialog(view).waitFor();
      await eventually(() => view.server.inputValue(), 'example.org');
      assert.equal(await view.username.inputValue(), 'robin');
      await view.password.fill(PASSWORD);
      await view.button('Sign In').click();
      await closed(view);
      assert.deepEqual(await signedIn(view), [ROBIN]);
    }
  );

  check(
    'an account at a homeserver without encryption signs in again without being asked',
    {
      at: HARBOR,
      start: {
        servers: { 'example.org': { baseUrl: 'http://matrix.example.org' }, 'other.example': {} },
        signedIn: [ROBIN],
        ended: { [ROBIN]: 'loggedOut' },
      },
    },
    async (view) => {
      await view.button('Sign In Again').click();
      await dialog(view).waitFor();
      await view.logIn('robin');
      await closed(view);
      assert.equal(await view.page.getByTestId('without-encryption').count(), 0);
      await title(view).filter({ hasText: 'Harbor Plans' }).waitFor();
    }
  );

  check(
    'a session that expired says so, and may be removed instead',
    { at: HARBOR, start: { servers, signedIn: [ROBIN], ended: { [ROBIN]: 'softLogout' } } },
    async (view) => {
      await view.page
        .getByText(`Your session for ${ROBIN} has expired. Sign in again to continue.`)
        .waitFor();
      await view.play('refuse', 'accounts.remove', { code: 'network', message: 'No answer.' });
      await pressSettled(view.button('Remove from This Device'));
      await view.page
        .getByText('Couldn’t remove the account from this device. No answer.')
        .waitFor();
      await view.play('allow', 'accounts.remove');
      await pressSettled(view.button('Remove from This Device'));
      await view.username.waitFor();
      assert.match(await view.at(), /^\/login\/example\.org/);
      assert.deepEqual(await signedIn(view), []);
    }
  );

  check(
    'on a phone the dialog is a page, and Back leaves it',
    { at: HARBOR, phone: true, start: withRobin },
    async (view) => {
      const { page } = view;
      await title(view).waitFor();
      await view.open(adding);
      await dialog(view).waitFor();
      const box = await view.page.getByTestId('add-account').boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
      await view.link('Register').click();
      await view.confirm.waitFor();
      await page.goBack();
      await view.button('Sign In').waitFor();
      await page.goBack();
      await closed(view);
      await eventually(() => view.at(), HARBOR);
      await view.open(adding);
      await view.username.fill('wren');
      await view.password.fill(PASSWORD);
      await view.button('Sign In').tap();
      await closed(view);
      await eventually(() => signedIn(view), [ROBIN, WREN]);
    }
  );

  check(
    'a screen reader is told what opens, and why a sign-on was refused',
    {
      at: adding,
      start: {
        servers: { 'example.org': { sso: [ONE], flows: [['m.login.registration_token']] } },
        signedIn: [ROBIN],
      },
    },
    async (view) => {
      const { page } = view;
      const named = (name) => page.getByRole('dialog', { name, exact: true });
      await named('Add Account').waitFor();
      const popup = await signOnWindow(view);
      await pick(popup, 'Gone');
      await eventually(
        async () => (await view.alerts()).join(' ').replace(/\s+/g, ' '),
        'Token sign-in This account has been deactivated.'
      );
      await view.link('Forgot password?').click();
      await named('Reset Password').waitFor();
      await page.goBack();
      await view.link('Register').click();
      await named('Create Account').waitFor();
      await view.confirm.waitFor();
      await view.username.fill('fern');
      await view.password.fill('long enough');
      await view.confirm.fill('long enough');
      await page.getByLabel('Registration Token').fill('weed');
      await view.button('Register').click();
      await named('Authentication').waitFor();
      await page.keyboard.press('Escape');
      await view.link('Sign In').click();
      await view.button('Sign In').waitFor();
      await view.logIn('robin');
      await named('Already Signed In').waitFor();
    }
  );

  check(
    'the limit of a homeserver is said in the dialog too',
    { at: adding, start: withRobin },
    async (view) => {
      await view.play(
        'refuse',
        'auth.loginPassword',
        refusal('M_LIMIT_EXCEEDED', 429, 'Slow down', { retryAfterMs: 9000 })
      );
      await view.logIn('wren');
      await eventually(
        () => view.alerts(),
        ['Too many attempts to log in. Try again in 9 seconds.']
      );
    }
  );
});
