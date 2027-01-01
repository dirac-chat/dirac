// What a sign-out shows while it runs and once it stopped part way, and what
// a sign-in that could not start on this device says. Needs no homeserver:
// the harness plays the backend.

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { pressSettled } from './support/pressAsItComes.mjs';

const base = process.env.SIGN_OUT_TEST_URL ?? 'http://127.0.0.1:8096';
const browserName = process.env.SIGN_OUT_TEST_BROWSER ?? 'msedge';
const browser = await openHarnessBrowser(browserName);

const PATIENCE = { timeout: 10_000 };

try {
  const context = await browser.newContext();
  const errors = [];
  let currentPage;
  const open = async (view) => {
    if (currentPage) await currentPage.close();
    const page = await context.newPage();
    currentPage = page;
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${base}/tests/sign-out.html?view=${view}`);
    return page;
  };
  // A step that times out says what the page showed.
  const shown = async (page, step) => {
    try {
      await step;
    } catch (error) {
      const text = await page.evaluate(() => document.body.innerText).catch(() => '');
      throw new Error(`${error.message}\npage: ${text}\npage errors: ${JSON.stringify(errors)}`);
    }
  };

  // Under way: every view says so, with no way to start it again, and
  // shows nothing of the account.
  const running = await open('running');
  const screen = running.getByTestId('teardown-unfinished');
  await shown(
    running,
    screen.getByText('Signing out @someone:example.org…', { exact: true }).waitFor(PATIENCE)
  );
  assert.ok(await screen.getByRole('button', { name: 'Finish Signing Out' }).isDisabled());
  assert.equal(await running.getByText('The old chat.').count(), 0);
  assert.equal(await running.getByText(/Removing/).count(), 0);

  // Stopped part way: it says so, and finishing it signs out.
  const stopped = await open('stopped');
  const left = stopped.getByTestId('teardown-unfinished');
  await left
    .getByText(
      'Couldn’t finish signing out @someone:example.org. Some data is still on this device.',
      {
        exact: true,
      }
    )
    .waitFor(PATIENCE);
  const finish = left.getByRole('button', { name: 'Finish Signing Out' });
  assert.ok(await finish.isEnabled());
  await finish.click();
  await stopped.waitForFunction(() =>
    window.mockBackend.calls().some((call) => call.method === 'accounts.remove')
  );
  const removal = (await stopped.evaluate(() => window.mockBackend.calls())).find(
    (call) => call.method === 'accounts.remove'
  );
  // That very slot, for the user's press on the sign-in shown.
  assert.deepEqual(
    removal.params,
    { account: 'pending:slot-1', reason: 'user', signIn: 'sign-in-1' },
    'that very slot'
  );

  // Stopped part way while nobody knows whether the account's deletion went
  // through: the screen says so, and finishing it says the user was told
  // (the backend refuses it otherwise).
  const notKnown = await open('notKnown');
  const warned = notKnown.getByTestId('teardown-unfinished');
  await shown(
    notKnown,
    warned
      .getByTestId('deletion-not-known')
      .getByText('Dirac does not know whether @someone:example.org was deleted.', { exact: true })
      .waitFor(PATIENCE)
  );
  if (process.env.SIGN_OUT_SHOTS) {
    const capture = async (look, query, viewport) => {
      const shot = await browser.newPage({ viewport });
      await shot.goto(`${base}/tests/sign-out.html?view=notKnown${query}`);
      await shot.getByTestId('deletion-not-known').waitFor(PATIENCE);
      await shot.screenshot({
        path: `${process.env.SIGN_OUT_SHOTS}/finish-signing-out-not-known-${look}.png`,
      });
      await shot.close();
    };
    await capture('desktop-dark', '', { width: 1280, height: 800 });
    await capture('phone-light', '&theme=light&screen=phone', { width: 390, height: 844 });
  }
  await warned.getByRole('button', { name: 'Finish Signing Out' }).click();
  await notKnown.waitForFunction(() =>
    window.mockBackend.calls().some((call) => call.method === 'accounts.remove')
  );
  const acknowledged = (await notKnown.evaluate(() => window.mockBackend.calls())).find(
    (call) => call.method === 'accounts.remove'
  );
  assert.deepEqual(acknowledged.params, {
    account: 'pending:slot-1',
    reason: 'user',
    signIn: 'sign-in-1',
    deletionAcknowledged: true,
  });

  // A sign-out that fails before it starts, from the loading screen: the
  // account stays, and the screen says so.
  const loading = await open('loading');
  await loading.getByRole('button', { name: 'Options' }).click();
  await loading.getByText('Log Out', { exact: true }).click();
  await shown(
    loading,
    loading
      .getByTestId('sign-out-failed')
      .getByText('Couldn’t finish signing out. the account registry did not answer', {
        exact: true,
      })
      .waitFor(PATIENCE)
  );
  assert.equal(await loading.getByTestId('teardown-unfinished').count(), 0);

  // A session the homeserver ended says so and waits for the user: nothing
  // is signed out of this device until they press "Remove from This
  // Device". When that fails, it says so, and it can be pressed again.
  const ended = await open('ended');
  const endedScreen = ended.getByTestId('session-ended');
  await shown(
    ended,
    endedScreen
      .getByText(
        'You’ve been signed out of @someone:example.org on this device. Sign in again to continue.',
        {
          exact: true,
        }
      )
      .waitFor(PATIENCE)
  );
  await ended.waitForTimeout(150);
  const removals = () =>
    ended.evaluate(
      () => window.mockBackend.calls().filter((call) => call.method === 'accounts.remove').length
    );
  assert.equal(await removals(), 0, 'signed out without being asked');
  const removeHere = endedScreen.getByRole('button', { name: 'Remove from This Device' });
  await pressSettled(removeHere);
  await shown(
    ended,
    endedScreen
      .getByText(
        'Couldn’t remove the account from this device. the account registry did not answer',
        {
          exact: true,
        }
      )
      .waitFor(PATIENCE)
  );
  assert.equal(await removals(), 1);
  // Still the same account, still waiting for the user.
  await endedScreen
    .getByText(
      'You’ve been signed out of @someone:example.org on this device. Sign in again to continue.',
      {
        exact: true,
      }
    )
    .waitFor(PATIENCE);
  await pressSettled(removeHere);
  await ended.waitForFunction(
    () =>
      window.mockBackend.calls().filter((call) => call.method === 'accounts.remove').length === 2
  );

  // "Sign In Again" keeps the account's data on this device: it signs
  // nothing out.
  const relogin = await open('ended');
  await relogin.getByTestId('session-ended').getByRole('button', { name: 'Sign In Again' }).click();
  await relogin.waitForTimeout(150);
  assert.equal(
    (await relogin.evaluate(() => window.mockBackend.calls())).filter(
      (call) => call.method === 'accounts.remove'
    ).length,
    0,
    'logging in again signed the account out of this device'
  );

  // A session that expired says so and waits for the user.
  const expired = await open('expired');
  await shown(
    expired,
    expired
      .getByText('Your session for @someone:example.org has expired. Sign in again to continue.', {
        exact: true,
      })
      .waitFor(PATIENCE)
  );
  assert.equal(
    (await expired.evaluate(() => window.mockBackend.calls())).filter(
      (call) => call.method === 'accounts.remove'
    ).length,
    0,
    'an expired session is not signed out by itself'
  );

  // A sign-in that could not start: the form says why, in the backend's
  // words, and keeps what was typed.
  const login = await open('login');
  await login.locator('input[name="usernameInput"]').fill('someone');
  await login.locator('input[name="passwordInput"]').fill('a password');
  await login.getByRole('button', { name: 'Sign In', exact: true }).click();
  await shown(
    login,
    login
      .getByText(
        'Couldn’t sign in. opening the account’s stores: the disk is full. Dirac could not yet delete what this sign-in stored on this device; finish signing out to delete it.',
        { exact: true }
      )
      .waitFor(PATIENCE)
  );
  assert.equal(await login.locator('input[name="usernameInput"]').inputValue(), 'someone');
  assert.equal(await login.locator('input[name="passwordInput"]').inputValue(), 'a password');

  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      browser: browserName,
      running: true,
      stopped: true,
      loading: true,
      ended: true,
      expired: true,
      login: true,
    })
  );
} finally {
  await browser.close();
}
