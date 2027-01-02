// Signing in and out, and several accounts, in the whole app on the mock
// backend: what each account keeps of its own, Back and Forward between them,
// an account that ends while one looks, in this tab or another, and what the
// page says when it cannot start (`start` in the page's query).

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { pressAsItComes, pressSettled, settled } from './support/pressAsItComes.mjs';

const WREN = '@wren:example.net';
/** Another account of the person's, with two rooms of its own. */
const wren = [
  'addAccount',
  {
    account: WREN,
    displayName: 'Wren Vale',
    rooms: [
      { roomId: '!mill:example.net', name: 'Mill Lane' },
      { roomId: '!weir:example.net', name: 'Weir' },
    ],
  },
];
const FILE = { file: 'shell' };
const TWO = { ...FILE, world: [wren] };

/** Calls `window.shell`: what happens to the account from outside. */
const shell = (page, method, ...args) =>
  page.evaluate(({ name, given }) => window.shell[name](...given), { name: method, given: args });

/** The address the app is on, as a person reads it. */
const address = (page) => decodeURIComponent(new URL(page.url()).hash.slice(1)).replace(/\/$/, '');

const signIn = async (page) => {
  await page.locator('input[name="usernameInput"]').fill('robin');
  await page.locator('input[name="passwordInput"]').fill('a password');
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
};
const signInPage = (page) => page.getByRole('button', { name: 'Sign In', exact: true });

await mainViewSuite((check) => {
  const opened = (view, name) => eventually(() => view.title.innerText(), name, 'the open room');
  /** The picture of an account on the rail, which leads to its Home. */
  const home = (view, name) =>
    view.page.getByRole('button', { name: new RegExp(`^${name}: Home`) });

  check('each account opens where one left it', TWO, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await opened(view, 'Attic');
    await home(view, 'Wren Vale').click();
    await view.link('Weir').click();
    await opened(view, 'Weir');
    await home(view, 'Robin Vale').click();
    await opened(view, 'Attic');
    await home(view, 'Wren Vale').click();
    await opened(view, 'Weir');
    // Back goes through the rooms as one saw them, each in its account.
    await page.goBack();
    await opened(view, 'Attic');
    await view.sees(view.link('Notices'));
    await page.goBack();
    await opened(view, 'Weir');
    await view.sees(view.link('Mill Lane'));
    await page.goForward();
    await opened(view, 'Attic');
    // The next start opens the account that was open last.
    await home(view, 'Wren Vale').click();
    await opened(view, 'Weir');
    const tab = await view.context.newPage();
    await tab.goto(`${page.url().split('#')[0]}#/`);
    await eventually(() => tab.getByTestId('room-title').innerText(), 'Weir');
    await tab.close();
  });

  check('a reload keeps the account and what Back leads to', TWO, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await opened(view, 'Attic');
    await home(view, 'Wren Vale').click();
    await view.link('Weir').click();
    await opened(view, 'Weir');
    await page.reload();
    await opened(view, 'Weir');
    await page.goBack();
    await page.goBack();
    await opened(view, 'Attic');
    await view.sees(view.link('Notices'), 'the other account’s rooms');
  });

  const typedWrong = { ...TWO, at: '/home/%23fifty%zz:example.org/' };
  check('an address typed wrong does not shut one out of the account', typedWrong, async (view) => {
    await view.sees(view.button('Join'), 'the room it may have meant');
    await home(view, 'Wren Vale').click();
    await view.sees(view.link('Weir'));
    await home(view, 'Robin Vale').click();
    await view.sees(view.link('Attic'));
  });

  check('signed out in another tab: the other account opens', TWO, async (view) => {
    const { page } = view;
    await home(view, 'Wren Vale').click();
    await view.link('Weir').click();
    await opened(view, 'Weir');
    await home(view, 'Robin Vale').click();
    await view.openRoom('Attic');
    await opened(view, 'Attic');
    await shell(page, 'signedOutElsewhere');
    await opened(view, 'Weir');
    assert.equal(await home(view, 'Robin Vale').count(), 0);
    // Nothing of the account that is gone comes back.
    await page.goBack();
    await page.waitForTimeout(500);
    await view.sees(home(view, 'Wren Vale'));
    assert.equal(await view.message('Boxes are upstairs').count(), 0);
    assert.equal(await view.link('Notices').count(), 0);
  });

  check('the last account signed out leads to the sign-in', FILE, async (view) => {
    const { page } = view;
    const mark = () => page.locator('#favicon').getAttribute('data-state');
    await view.openRoom('Harbor Plans');
    await view.sees(view.message('See you at the pier'));
    await view.openRoom('Attic');
    await eventually(mark, 'highlight');
    await shell(page, 'signedOutElsewhere');
    await view.sees(signInPage(page));
    assert.equal(address(page), '/login/example.org');
    assert.equal(await page.getByText('Boxes are upstairs').count(), 0);
    assert.equal(await mark(), 'none', 'the icon');
    // Whoever signs in next starts at Home, not in the room of the one before.
    await signIn(page);
    await view.sees(view.link('Attic'));
    await eventually(() => address(page), '/home');
    await view.openRoom('Harbor Plans');
    await view.sees(view.message('See you at the pier'));
  });

  check('signing out from the settings asks first', FILE, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await view.sees(view.message('Boxes are upstairs'));
    await view.button('Settings').click();
    await view.button('Log out').first().click();
    const question = page.getByTestId('logout-dialog');
    await question.getByText('Log out of this account?').waitFor();
    await question.getByRole('button', { name: 'Cancel' }).click();
    await question.waitFor({ state: 'detached' });
    assert.deepEqual(await view.asked('accounts.remove'), []);
    await view.button('Log out').first().click();
    await question.getByRole('button', { name: 'Log Out' }).click();
    await view.sees(signInPage(page));
    assert.equal((await view.asked('accounts.remove')).length, 1);
  });

  const WARNING =
    'Logging out permanently deletes any unsent messages, attachments, and edits. You can cancel and send them first.';

  check('logging out warns of what is not sent yet', FILE, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await view.sees(view.message('Boxes are upstairs'));
    await shell(page, 'unsent', true);
    await view.button('Settings').click();
    await view.button('Log out').first().click();
    const question = page.getByTestId('logout-dialog');
    await question.getByText('Log out of this account?').waitFor();
    assert.equal(await question.getByText('Unsent Messages', { exact: true }).count(), 1);
    assert.equal(await question.getByText(WARNING, { exact: true }).count(), 1);
    await question.getByRole('button', { name: 'Cancel' }).click();
    await question.waitFor({ state: 'detached' });
    assert.deepEqual(await view.asked('accounts.remove'), []);
    await view.button('Log out').first().click();
    await pressSettled(question.getByRole('button', { name: 'Log Out' }));
    await view.sees(signInPage(page));
    assert.equal((await view.asked('accounts.remove')).length, 1);
  });

  check('logging out does not wait for whether all is sent', FILE, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await view.sees(view.message('Boxes are upstairs'));
    await shell(page, 'unsent', null);
    await view.button('Settings').click();
    await view.button('Log out').first().click();
    const question = page.getByTestId('logout-dialog');
    await question.getByText('Log out of this account?').waitFor();
    await settled(page);
    const logOut = question.getByRole('button', { name: 'Log Out' });
    const place = await logOut.boundingBox();
    // An answer that comes late moves nothing.
    await shell(page, 'unsent', true);
    await settled(page);
    assert.equal(await question.getByText('Unsent Messages').count(), 0);
    assert.deepEqual(await logOut.boundingBox(), place);
    await logOut.click();
    await view.sees(signInPage(page));
    assert.equal((await view.asked('accounts.remove')).length, 1);
  });

  check('a session the homeserver ended says so, and waits', FILE, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await view.sees(view.message('Boxes are upstairs'));
    await shell(page, 'sessionEnded');
    await view.sees(
      page.getByText(
        'You’ve been signed out of @robin:example.org on this device. Sign in again to continue.'
      )
    );
    await view.sees(view.button('Sign In Again'));
    await view.sees(view.button('Remove from This Device'));
    assert.deepEqual(await view.asked('accounts.remove'), [], 'nothing is removed by itself');
  });

  check('a press made as the session ends removes nothing', FILE, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await view.sees(view.message('Boxes are upstairs'));
    await pressAsItComes(page, 'Remove from This Device', 'window.shell.sessionEnded()');
    await settled(page);
    assert.deepEqual(await view.asked('accounts.remove'), []);
    await pressSettled(view.button('Remove from This Device'));
    await eventually(async () => (await view.asked('accounts.remove')).length, 1);
  });

  /** The account is gone, which the app says over the sign-in. */
  const removedEnded = async (view) => {
    const notice = view.page.getByTestId('session-left-notice');
    await notice.getByRole('button', { name: 'OK' }).click();
    await view.sees(signInPage(view.page));
  };

  check('removing an ended account asks first if something is not sent', FILE, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await view.sees(view.message('Boxes are upstairs'));
    await shell(page, 'unsent', true);
    await shell(page, 'sessionEnded');
    const card = page.getByTestId('session-ended').getByRole('button', {
      name: 'Remove from This Device',
    });
    const question = page.getByTestId('settings-question');
    await card.waitFor();
    await settled(page);
    await card.dblclick();
    await question.getByText('Remove Account from This Device?', { exact: true }).waitFor();
    await question
      .getByText(
        'You’ll permanently lose any unsent messages, attachments, and edits for this account. To send them, cancel and sign in again.',
        { exact: true }
      )
      .waitFor();
    await settled(page);
    assert.deepEqual(await view.asked('accounts.remove'), [], 'the second press of two');
    await question.getByRole('button', { name: 'Cancel' }).click();
    await question.waitFor({ state: 'detached' });
    assert.deepEqual(await view.asked('accounts.remove'), []);
    await pressSettled(card);
    await pressSettled(question.getByRole('button', { name: 'Remove from This Device' }));
    await removedEnded(view);
    assert.equal((await view.asked('accounts.remove')).length, 1);
  });

  check('removing an ended account does not wait for whether all is sent', FILE, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await view.sees(view.message('Boxes are upstairs'));
    await shell(page, 'unsent', null);
    await shell(page, 'sessionEnded');
    await pressSettled(view.button('Remove from This Device'));
    await removedEnded(view);
    assert.equal((await view.asked('accounts.remove')).length, 1);
    assert.equal(await page.getByTestId('settings-question').count(), 0);
  });

  check('the session of the other account ends beside the open one', TWO, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await view.sees(view.message('Boxes are upstairs'));
    await shell(page, 'sessionEnded', WREN);
    await page.waitForTimeout(500);
    await view.sees(view.message('Boxes are upstairs'), 'the room stays');
    assert.equal(await page.getByTestId('session-ended').count(), 0);
  });

  check('open in another tab already', { ...FILE, query: '?start=taken' }, async (view) => {
    const { page } = view;
    await view.sees(
      page.getByText(
        'The app is already open in another tab. This browser can run it in one tab at a time.'
      )
    );
    // Once the other one is closed.
    await page.evaluate(() => window.shell.start('mine'));
    await view.button('Retry').click();
    await view.sees(view.link('Attic'));
  });

  const tooOld = { ...FILE, query: '?start=unsupported' };
  check('a browser that is too old says so', tooOld, async (view) => {
    await view.sees(
      view.page.getByText(
        'This browser is too old to run Dirac: it cannot keep Dirac to one tab. Update the browser or use another one.'
      )
    );
  });

  const noConfig = { ...FILE, query: '?start=noConfig' };
  check('the file it is set up by cannot be read', noConfig, async (view) => {
    const { page } = view;
    await view.sees(page.getByText('Failed to load client configuration file.'));
    await view.sees(view.button('Continue'));
    await page.evaluate(() => window.shell.start('mine'));
    await view.button('Retry').click();
    await view.sees(view.link('Attic'));
  });
});
