// What is opened under one account never acts as another, against a test
// homeserver with two accounts signed in in one tab: another account's
// space that it never visited and Join with Address from its add button open
// in that account, and the space's menu dismisses, has the open account's
// entries and acts in that account, switching to it where an entry needs it;
// Back from a switch, from the tab's first page, returns to
// the first account; a settings dialog open on a phone closes when another
// account is switched to; a page notification opens its own account; and
// Back after Add Account returns to the first account. Switches go through
// the rail, or through the switch action a development build hands the page.
import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { closeSettings, openRoomSettings, settingsOf } from './support/openSettings.mjs';
import { installSwitchControls } from './support/switchControls.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const allAccounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || allAccounts.length < 3) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and three DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'chromium';
const [first, second, third] = allAccounts;
const PATIENCE = { timeout: 60_000 };
const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
/**
 * Signs a further account in with Add Account, from the rail's tile, over
 * the open account's page; the new account opens at its Home.
 */
const addAccount = async (page, { user, password }) => {
  await page.getByTestId('add-account-tab').click(PATIENCE);
  const dialog = page.getByTestId('add-account');
  await dialog.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  await dialog.locator('input[name="usernameInput"]').fill(user);
  await dialog.locator('input[name="passwordInput"]').fill(password);
  await dialog.getByRole('button', { name: 'Sign In', exact: true }).click();
  await dialog.waitFor({ state: 'detached', ...PATIENCE });
  // The dialog closes a moment before the new account shows: a click on the
  // rail meanwhile is undone when it does.
  await page.waitForFunction(
    (localpart) => document.documentElement.dataset.account?.startsWith(`@${localpart}:`),
    user,
    PATIENCE
  );
};

const errors = [];
const consoleLines = [];

const until = async (check, { timeout } = PATIENCE) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
  }
};

const fillLogin = async (page, user, password) => {
  await page.waitForURL((url) => `${url.href}/`.startsWith(loginUrl), PATIENCE);
  await page.locator('input[name="usernameInput"]').fill(user);
  await page.locator('input[name="passwordInput"]').fill(password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
};

const results = [];
/** Runs one case; a failure is recorded and the next case still runs. */
let mainPage;
const step = async (name, body) => {
  try {
    await body();
    results.push(`${name}: pass`);
  } catch (error) {
    const lines = String(error?.message ?? error).split('\n');
    const waiting = lines.find((line) => line.includes('waiting for')) ?? '';
    const now = mainPage ? await shown(mainPage).catch(() => ({})) : {};
    results.push(
      `${name}: FAIL ${lines.slice(0, 6).join(' ')} ${waiting.trim()} ` +
        `[page shows ${now.account} at ${now.path}]`
    );
  }
};

function shown(page) {
  return page.evaluate(() => ({
    account: document.documentElement.dataset.account,
    path: document.documentElement.dataset.path,
  }));
}
const showsAccount = (page, userId) =>
  page.waitForFunction((id) => document.documentElement.dataset.account === id, userId, PATIENCE);

/**
 * Makes the window a phone's or a computer's, and waits until the client has
 * its new layout. It gets a new router with that, and an account switched to
 * through the old one, in the moment between, changes the address only and
 * never shows. The switch a test calls is replaced once the new one is in use.
 */
const resize = async (page, size) => {
  const old = await page.evaluateHandle(() => window.diracSwitchAccount);
  await page.setViewportSize(size);
  await page.waitForFunction(
    (before) =>
      typeof window.diracSwitchAccount === 'function' && window.diracSwitchAccount !== before,
    old,
    PATIENCE
  );
};

const run = async (context, page) => {
  mainPage = page;
  const a = await device(homeserver, first);
  const b = await device(homeserver, second);
  const outsider = await device(homeserver, third);
  const notes = await a.createRoom({ name: 'Avery Notes' });
  await a.send(notes, 'notes of the first account');
  const hall = await a.createRoom({ name: 'Shared Hall', preset: 'public_chat' });
  await b.join(hall);
  // A space of the second account, never opened there, that the first
  // account is not in.
  const yard = await b.createRoom({
    name: 'Morgan Yard',
    preset: 'public_chat',
    creation_content: { type: 'm.space' },
  });
  const shed = await b.createRoom({ name: 'Morgan Shed', preset: 'public_chat' });
  await b.setState(yard, 'm.space.child', shed, { via: [b.server] });
  // A space inside it that the second account keeps on its rail, so its
  // menu offers Remove from Sidebar.
  const porch = await b.createRoom({
    name: 'Morgan Porch',
    preset: 'public_chat',
    creation_content: { type: 'm.space' },
  });
  await b.setState(yard, 'm.space.child', porch, { via: [b.server] });
  const deck = await b.createRoom({
    name: 'Morgan Deck',
    preset: 'public_chat',
    creation_content: { type: 'm.space' },
  });
  await b.setState(yard, 'm.space.child', deck, { via: [b.server] });
  await b.setAccountData('in.cinny.spaces', { sidebar: [yard, porch, deck] });
  // A public space neither account is in, for Join with Address.
  const square = await outsider.createRoom({
    name: 'Town Square',
    preset: 'public_chat',
    creation_content: { type: 'm.space' },
  });

  // Page notifications are recorded, not shown, so that a click can be made.
  await context.grantPermissions(['notifications'], { origin: base });
  await context.addInitScript(() => {
    const made = [];
    Reflect.set(window, 'madeNotifications', made);
    class RecordedNotification {
      static permission = 'granted';

      static requestPermission = async () => 'granted';

      constructor(title, options) {
        this.title = title;
        this.options = options;
        this.onclick = null;
        made.push(this);
      }

      close() {
        this.closed = true;
      }
    }
    Reflect.set(window, 'Notification', RecordedNotification);
  });

  await page.goto(`${base}/`);
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  await fillLogin(page, first.user, first.password);
  await showsAccount(page, a.userId);
  await addAccount(page, second);
  await showsAccount(page, b.userId);
  await page.bringToFront();
  await page.waitForFunction(() => typeof window.diracSwitchAccount === 'function');
  const group = (who) => `[data-testid="account-group"][data-account="${who.userId}"]`;
  await page.locator(group(b)).waitFor(PATIENCE);

  await step('foreign unvisited space', async () => {
    // 1. Another account's space it never opened, from the rail on a desktop:
    // it opens in that account, at its own page, and offers nothing to join.
    await page.evaluate(
      (input) => window.diracSwitchAccount(input.account, { kind: 'room', roomId: input.notes }),
      { account: a.userId, notes }
    );
    await showsAccount(page, a.userId);
    await page.getByText('notes of the first account').first().waitFor(PATIENCE);
    await page.locator(`${group(b)} button[data-id="${yard}"]`).waitFor(PATIENCE);
    await page.locator(`${group(b)} button[data-id="${yard}"]`).click();
    await until(async () => {
      const now = await shown(page);
      assert.equal(now.account, b.userId, `the space opened as ${now.account} at ${now.path}`);
      assert.match(decodeURIComponent(now.path), /\/lobby\/?/);
    });
    await page.getByText('Morgan Shed').first().waitFor(PATIENCE);
  });

  await step('foreign space menu', async () => {
    await page.evaluate(
      (account) => window.diracSwitchAccount(account, { kind: 'home' }),
      a.userId
    );
    await showsAccount(page, a.userId);
    const tile = page.locator(`${group(b)} button[data-id="${yard}"]`);
    const markRead = page.getByRole('button', { name: 'Mark as Read', exact: true });
    const copyLink = page.getByRole('button', { name: 'Copy Link', exact: true });
    const row = page.locator(`[data-room-id="${notes}"]`).first();
    const openMenu = async () => {
      await tile.click({ button: 'right', ...PATIENCE });
      await copyLink.waitFor(PATIENCE);
    };
    const roomOpens = async () => {
      await copyLink.waitFor({ state: 'detached', timeout: 5000 });
      await row.click(PATIENCE);
      await page.getByTestId('room-title').getByText('Avery Notes').waitFor(PATIENCE);
      await showsAccount(page, a.userId);
    };

    await openMenu();
    assert.equal(await markRead.getAttribute('aria-disabled'), 'true');
    // Click the popout's backdrop as a user would, then click the room row.
    await page.mouse.click(1000, 400);
    await roomOpens();

    await page.locator(`${group(a)} [data-testid="home-tab"]`).click(PATIENCE);
    await openMenu();
    await page.keyboard.press('Escape');
    await roomOpens();

    // Observe the text at the clipboard boundary in all three browser engines.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (text) => Reflect.set(window, 'copiedSpace', text) },
      });
    });
    await openMenu();
    await copyLink.click(PATIENCE);
    await copyLink.waitFor({ state: 'detached', ...PATIENCE });
    // The link names servers, which are asked for first.
    await until(async () => {
      const copied = await page.evaluate(() => Reflect.get(window, 'copiedSpace'));
      assert.equal(copied?.split('?')[0], `https://matrix.to/#/${yard}`);
    });
    await showsAccount(page, a.userId);

    await outsider.join(shed);
    await outsider.send(shed, 'Unread in the other account');
    const unread = tile.getByTestId('unread-badge');
    await unread.waitFor(PATIENCE);
    await openMenu();
    await markRead.click(PATIENCE);
    await copyLink.waitFor({ state: 'detached', ...PATIENCE });
    await unread.waitFor({ state: 'detached', ...PATIENCE });
    await showsAccount(page, a.userId);
  });

  await step('foreign space menu entries', async () => {
    // The menu of another account's space has the entries of the open
    // account's own space menu, in the same order. Invite, which needs the
    // account on the screen, opens the space there first.
    const names = [
      'Mark as Read',
      'Pin',
      'Remove from Sidebar',
      'Invite',
      'Copy Link',
      'Space Settings',
    ];
    const entries = async () => {
      await page.getByRole('button', { name: 'Copy Link', exact: true }).waitFor(PATIENCE);
      const found = (
        await Promise.all(
          names.map(async (name) => {
            const entry = page.getByRole('button', { name, exact: true });
            if ((await entry.count()) === 0) return undefined;
            return { name, y: (await entry.first().boundingBox())?.y ?? 0 };
          })
        )
      ).filter((entry) => entry !== undefined);
      return found.sort((x, y) => x.y - y.y).map((entry) => entry.name);
    };
    const closeMenu = async () => {
      await page.keyboard.press('Escape');
      await page
        .getByRole('button', { name: 'Copy Link', exact: true })
        .waitFor({ state: 'detached', ...PATIENCE });
    };
    const openAs = async (who) => {
      await page.evaluate((account) => window.diracSwitchAccount(account, { kind: 'home' }), who);
      await showsAccount(page, who);
    };
    const tileOf = (owner, spaceId) => page.locator(`${group(owner)} button[data-id="${spaceId}"]`);

    await openAs(b.userId);
    await tileOf(b, porch).click({ button: 'right', ...PATIENCE });
    const own = await entries();
    await closeMenu();
    await tileOf(b, yard).click({ button: 'right', ...PATIENCE });
    const ownOrphan = await entries();
    await closeMenu();
    assert.deepEqual(own, names, `the open account's menu: ${own}`);

    await openAs(a.userId);
    await tileOf(b, porch).click({ button: 'right', ...PATIENCE });
    assert.deepEqual(await entries(), own, "another account's space menu");
    await closeMenu();
    await tileOf(b, yard).click({ button: 'right', ...PATIENCE });
    assert.deepEqual(await entries(), ownOrphan, "another account's top space menu");

    // Space Settings: they open as that account over what is on the screen,
    // which is still there once they are left.
    await page.getByRole('button', { name: 'Space Settings', exact: true }).click(PATIENCE);
    const yardName = settingsOf(page).getByRole('textbox', { name: 'Name of the space' });
    await yardName.waitFor(PATIENCE);
    assert.match(page.url(), new RegExp(`settingsAccount=${encodeURIComponent(b.userId)}`));
    await showsAccount(page, a.userId);
    await closeSettings(page, PATIENCE);
    await showsAccount(page, a.userId);

    // Invite: the space opens in its account, with the invite prompt.
    await tileOf(b, yard).click({ button: 'right', ...PATIENCE });
    await page.getByRole('button', { name: 'Invite', exact: true }).click(PATIENCE);
    await showsAccount(page, b.userId);
    const prompt = page.getByRole('dialog', { name: 'Invite people' });
    await prompt.waitFor(PATIENCE);
    await prompt.getByRole('button', { name: 'Close', exact: true }).click(PATIENCE);
    await prompt.waitFor({ state: 'detached', ...PATIENCE });

    // Remove from Sidebar: taken off that account's rail at once, as that
    // account, without leaving the one on the screen; a second one right
    // after it does not bring the first back.
    await openAs(a.userId);
    await tileOf(b, porch).click({ button: 'right', ...PATIENCE });
    await page.getByRole('button', { name: 'Remove from Sidebar', exact: true }).click(PATIENCE);
    await tileOf(b, porch).waitFor({ state: 'detached', ...PATIENCE });
    await tileOf(b, deck).click({ button: 'right', ...PATIENCE });
    await page.getByRole('button', { name: 'Remove from Sidebar', exact: true }).click(PATIENCE);
    await tileOf(b, deck).waitFor({ state: 'detached', ...PATIENCE });
    await until(async () => {
      const order = await b.getAccountData('in.cinny.spaces');
      assert.deepEqual(order.sidebar, [yard], `the order is ${JSON.stringify(order)}`);
    });
    await page.waitForTimeout(2000);
    assert.equal(await tileOf(b, porch).count(), 0, 'the first space came back');
    assert.equal(await tileOf(b, deck).count(), 0, 'the second space came back');
    await showsAccount(page, a.userId);
  });

  await step('join with address', async () => {
    await page.evaluate(
      (account) => window.diracSwitchAccount(account, { kind: 'home' }),
      b.userId
    );
    await showsAccount(page, b.userId);
    // 2. Join with Address from the first account's add button, while the
    // second is open: the address opens in the first account.
    await page.locator(`${group(a)} [data-testid="create-tab"]`).click();
    await page.getByRole('button', { name: 'Join with an address' }).click();
    await page.locator('input[placeholder="#community:server"]').fill(square);
    await page.getByRole('button', { name: 'Open', exact: true }).click();
    await until(async () => {
      const now = await shown(page);
      assert.equal(now.account, a.userId, `the address opened as ${now.account} at ${now.path}`);
      assert.ok(decodeURIComponent(now.path).includes(square), now.path);
    });
  });

  await step('back from unkeyed entry', async () => {
    // 3. Back from a switch made on the tab's first page (an entry the router
    // gave no key) returns to the first account at its room.
    const fresh = await context.newPage();
    fresh.on('pageerror', (error) => errors.push(`fresh: ${error.message}`));
    await fresh.goto(`${base}/#/home/${encodeURIComponent(notes)}`);
    await fresh.getByText('notes of the first account').first().waitFor(PATIENCE);
    await showsAccount(fresh, a.userId);
    await fresh.locator(`${group(b)} [data-testid="account-home"]`).click();
    await showsAccount(fresh, b.userId);
    await fresh.goBack();
    await until(async () => {
      const now = await shown(fresh);
      assert.equal(now.account, a.userId, `Back showed ${now.account} at ${now.path}`);
    });
    await fresh.getByText('notes of the first account').first().waitFor(PATIENCE);
    await fresh.close();
  });

  await step('phone dialog across switch', async () => {
    // 4. The settings of a room open on a phone close with a switch to
    // another account, instead of opening again as that account.
    await resize(page, { width: 390, height: 844 });
    await page.evaluate(
      (input) => window.diracSwitchAccount(input.account, { kind: 'room', roomId: input.hall }),
      { account: a.userId, hall }
    );
    await showsAccount(page, a.userId);
    await page.getByTestId('room-title').getByText('Shared Hall').first().waitFor(PATIENCE);
    const settingsShown = await openRoomSettings(page, undefined, PATIENCE);
    // On a phone they open on their list of pages.
    await settingsShown.getByRole('button', { name: 'Emojis & Stickers' }).waitFor(PATIENCE);
    await page.evaluate(
      (account) => window.diracSwitchAccount(account, { kind: 'notifications' }),
      b.userId
    );
    await showsAccount(page, b.userId);
    await page.waitForTimeout(1500);
    assert.equal(
      await settingsShown.count(),
      0,
      "the first account's room settings opened as the second account"
    );
    await resize(page, { width: 1280, height: 900 });
    // The list of Home stands beside the page once the wide layout is drawn.
    await page.getByRole('link', { name: 'Message Search', exact: true }).waitFor(PATIENCE);
  });

  await step('page notification click', async () => {
    // 5. A page notification of the first account, clicked while the second
    // is open, opens the first account's invitations.
    await page.evaluate(
      (account) => window.diracSwitchAccount(account, { kind: 'home' }),
      a.userId
    );
    await showsAccount(page, a.userId);
    await page.waitForTimeout(2000);
    await outsider.createRoom({ name: 'Invitation for Avery', invite: [a.userId] });
    await page
      .waitForFunction(
        () => Reflect.get(window, 'madeNotifications').some((n) => n.title === 'Invitation'),
        null,
        PATIENCE
      )
      .catch(async () => {
        const known = await page.evaluate(() => ({
          made: Reflect.get(window, 'madeNotifications').map((n) => n.title),
          list: document.querySelector('nav, [data-testid="home"]')?.textContent?.slice(0, 300),
          invites: [...document.querySelectorAll('a')]
            .filter((link) => link.textContent?.startsWith('Invites'))
            .map((link) => link.textContent),
        }));
        assert.fail(`no notification of the invitation: ${JSON.stringify(known)}`);
      });
    await page.evaluate(
      (account) => window.diracSwitchAccount(account, { kind: 'home' }),
      b.userId
    );
    await showsAccount(page, b.userId);
    await page.evaluate(() => {
      const invitation = Reflect.get(window, 'madeNotifications').find(
        (n) => n.title === 'Invitation'
      );
      invitation.onclick?.();
    });
    await until(async () => {
      const now = await shown(page);
      assert.equal(now.account, a.userId, `the invitation opened as ${now.account} at ${now.path}`);
      assert.match(now.path, /invites/);
    });
  });

  await step('back after add account', async () => {
    // A third account signed in from the rail's Add Account, over the first
    // account's room: it opens at its Home; Back returns to the room as the
    // first account, with the dialog closed.
    await page.evaluate(
      (input) => window.diracSwitchAccount(input.account, { kind: 'room', roomId: input.notes }),
      { account: a.userId, notes }
    );
    await showsAccount(page, a.userId);
    await page.getByText('notes of the first account').first().waitFor(PATIENCE);
    await page.getByTestId('add-account-tab').click();
    const dialog = page.getByTestId('add-account');
    await dialog.locator('input[name="usernameInput"]').waitFor(PATIENCE);
    await dialog.locator('input[name="usernameInput"]').fill(third.user);
    await dialog.locator('input[name="passwordInput"]').fill(third.password);
    await dialog.getByRole('button', { name: 'Sign In', exact: true }).click();
    await showsAccount(page, outsider.userId);
    await dialog.waitFor({ state: 'detached', ...PATIENCE });
    await page.goBack();
    await until(async () => {
      const now = await shown(page);
      assert.equal(now.account, a.userId, `Back showed ${now.account} at ${now.path}`);
      assert.ok(decodeURIComponent(now.path).includes(notes), now.path);
    });
    await page.waitForTimeout(1000);
    assert.equal(await dialog.count(), 0, 'Back reopened Add Account');
  });

  // Hold a real account at each registry state without relying on the
  // timing of startup or signing out. Its own room and space streams run.
  const holdAccount = (held) =>
    page.evaluate(
      async ({ account, patch }) => {
        const modulePath = '/src/app/state/backend.ts';
        const { startBackend } = await import(modulePath);
        const { accounts } = await startBackend();
        const control = Reflect.get(window, 'heldAccount');
        const apply = control?.apply ?? accounts.applyOps.bind(accounts);
        const summary = control?.summary ?? accounts.get(account);
        if (!summary) throw new Error('test account is missing');
        Reflect.set(window, 'heldAccount', patch ? { apply, summary } : undefined);
        Object.defineProperty(accounts, 'applyOps', {
          configurable: true,
          value: patch
            ? (ops) => apply(ops.filter((op) => (op.key ?? op.value?.account) !== account))
            : apply,
        });
        accounts.enqueue(() =>
          apply([{ op: 'upsert', value: patch ? { ...summary, ...patch } : summary }])
        );
        accounts.flush();
      },
      { account: b.userId, patch: held }
    );
  const homeB = page.locator(group(b)).getByTestId('account-home');
  const recovery = page.getByTestId('account-recovery');
  const end = recovery.getByTestId('session-ended');
  const notesTitle = page.getByTestId('room-title').getByText('Avery Notes', { exact: true });
  const selectNotes = () =>
    page.evaluate(
      ({ account, roomId }) => window.diracSwitchAccount(account, { kind: 'room', roomId }),
      { account: a.userId, roomId: notes }
    );
  const dismiss = async () => {
    await page.keyboard.press('Escape');
    await recovery.waitFor({ state: 'detached', timeout: 5000 });
    await notesTitle.waitFor({ timeout: 5000 });
  };
  const note = { at: 1_800_000_000_000, what: 'tokenRefused', refreshRefused: false };

  await step('ended account from its tile, room link, notification and history', async () => {
    await homeB.click(PATIENCE);
    await showsAccount(page, b.userId);
    await outsider.createRoom({ name: 'Invitation for Morgan', invite: [b.userId] });
    await page.waitForFunction(
      (who) =>
        Reflect.get(window, 'madeNotifications').some(
          (n) => n.options.tag === `dirac-invites:${who}`
        ),
      b.userId,
      PATIENCE
    );
    await selectNotes();
    await notesTitle.waitFor(PATIENCE);
    const current = page.url();
    await holdAccount({ attention: 'loggedOut', whyEnded: note });
    try {
      const groupB = page.locator(group(b));
      const sessionProblem = groupB.getByRole('button', { name: 'Session ended. Sign in again' });
      await sessionProblem.waitFor(PATIENCE);
      assert.equal(await groupB.getByTestId('account-shield').count(), 0);
      await sessionProblem.click(PATIENCE);
      await end.getByText('Sign In Again', { exact: true }).waitFor({ timeout: 5000 });
      assert.match(await end.getByTestId('session-ended-reason').innerText(), /no longer accepts/);
      assert.ok((await end.innerText()).includes(b.userId));
      assert.equal(page.url(), current);
      await notesTitle.waitFor(PATIENCE);
      await dismiss();

      await homeB.click(PATIENCE);
      await end.waitFor(PATIENCE);
      await dismiss();

      const outcome = await page.evaluate(
        ({ account, roomId }) => window.diracSwitchAccount(account, { kind: 'room', roomId }),
        { account: b.userId, roomId: hall }
      );
      assert.deepEqual(outcome, { status: 'attention' });
      await end.waitFor(PATIENCE);
      await dismiss();

      await page.evaluate((who) => {
        const notification = Reflect.get(window, 'madeNotifications').find(
          (n) => n.options.tag === `dirac-invites:${who}`
        );
        notification.onclick?.();
      }, b.userId);
      await end.waitFor(PATIENCE);
      await dismiss();

      await page.goBack();
      await end.waitFor(PATIENCE);
      assert.equal(page.url(), current);
      await dismiss();
    } finally {
      await holdAccount(null);
    }
  });

  await step('expired or failed account from its space', async () => {
    await selectNotes();
    const tile = page.locator(`${group(b)} button[data-id="${yard}"]`);
    try {
      await holdAccount({
        attention: 'softLogout',
        whyEnded: { ...note, softLogout: true },
      });
      await tile.click(PATIENCE);
      await end.getByText(/has expired/).waitFor({ timeout: 5000 });
      await dismiss();
      await holdAccount({
        attention: 'startFailed',
        phase: 'failed',
        whyEnded: { ...note, what: 'startFailed', error: 'internal' },
      });
      await tile.click(PATIENCE);
      await end
        .getByText(/couldn’t open the data/)
        .first()
        .waitFor({ timeout: 5000 });
      await dismiss();
    } finally {
      await holdAccount(null);
    }
  });

  await step('account with cleanup in progress or unfinished', async () => {
    const cleanup = recovery.getByTestId('teardown-unfinished');
    try {
      await holdAccount({ cleaning: { removing: true, running: true } });
      await homeB.click(PATIENCE);
      await cleanup.getByText(/Signing out/).waitFor({ timeout: 5000 });
      assert.ok(await cleanup.getByRole('button').isDisabled());
      await holdAccount({ attention: 'teardownUnfinished' });
      await cleanup.getByText(/Couldn’t finish signing out/).waitFor(PATIENCE);
      await dismiss();
      await holdAccount({ attention: 'clearUnfinished' });
      await homeB.click(PATIENCE);
      await recovery
        .getByTestId('clear-unfinished')
        .getByText(/couldn’t finish clearing the cache/)
        .waitFor(PATIENCE);
      await dismiss();
    } finally {
      await holdAccount(null);
    }
  });

  await step('account starts while a switch is waiting or after its timeout', async () => {
    const failure = page.getByTestId('switch-failure');
    try {
      // Pending logins have no rail tile. A request aimed there waits too.
      await holdAccount({ phase: 'pending' });
      await page.evaluate((account) => {
        Reflect.set(
          window,
          'switchWhilePending',
          window.diracSwitchAccount(account, { kind: 'home' })
        );
      }, b.userId);
      await notesTitle.waitFor(PATIENCE);
      await holdAccount({ phase: 'restoring' });
      await holdAccount(null);
      assert.equal(
        await page.evaluate(async () => (await Reflect.get(window, 'switchWhilePending')).status),
        'opened'
      );
      await showsAccount(page, b.userId);

      await selectNotes();
      const current = page.url();
      await holdAccount({ phase: 'restoring' });
      await page.goBack();
      await notesTitle.waitFor(PATIENCE);
      await page.waitForURL(current, PATIENCE);
      await holdAccount(null);
      await showsAccount(page, b.userId);

      await selectNotes();
      await holdAccount({ phase: 'restoring' });
      await homeB.click(PATIENCE);
      await notesTitle.waitFor(PATIENCE);
      await failure.getByText(/cannot be opened now/).waitFor({ timeout: 12_000 });
      await notesTitle.waitFor(PATIENCE);
      await holdAccount(null);
      await homeB.click(PATIENCE);
      await showsAccount(page, b.userId);
    } finally {
      await holdAccount(null);
    }
  });

  await step('Android Back dismisses recovery before an open settings editor', async () => {
    await resize(page, { width: 390, height: 844 });
    try {
      await selectNotes();
      await notesTitle.waitFor(PATIENCE);
      const settings = await openRoomSettings(page, 'Overview', PATIENCE);
      const name = settings.getByRole('textbox', { name: 'Name of the room', exact: true });
      await name.fill('An unsaved room name');
      await holdAccount({ attention: 'loggedOut', whyEnded: note });
      await page.evaluate(
        (account) => window.diracSwitchAccount(account, { kind: 'notifications' }),
        b.userId
      );
      await end.waitFor(PATIENCE);
      assert.equal(await page.evaluate(() => Reflect.get(window, '__diracHandleBack')()), true);
      await recovery.waitFor({ state: 'detached', timeout: 5000 });
      assert.equal(await name.inputValue(), 'An unsaved room name');
    } finally {
      await holdAccount(null);
      await resize(page, { width: 1280, height: 900 });
    }
  });

  console.log(results.map((line) => `CASE ${line}`).join('\n'));
  assert.deepEqual(
    results.filter((line) => !line.endsWith(': pass')),
    []
  );
  assert.deepEqual(errors, []);
};

const browser = await launchBackendBrowser(browserName);
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const config = {
    defaultHomeserver: 0,
    homeserverList: [homeserver],
    allowCustomHomeservers: false,
    hashRouter: { enabled: true, basename: '/' },
  };
  await context.route('**/config.json', (route) => route.fulfill({ json: config }));
  await context.addInitScript(installSwitchControls);
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    await run(context, page);
  } catch (error) {
    console.error(['URL', page.url()].join(': '));
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    console.error(['PAGE', text.slice(0, 1200)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...consoleLines.slice(-12)].join(' | '));
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, ownership: true }));
  await context.close();
} finally {
  await browser.close();
}
