// Escape in a dialog's text field, on a desktop, against a real homeserver:
// it closes the dialog (Invite, Report, Join with Address, Add Account, Jump
// to Time), the settings of a room and of a space, and the emoji board, also
// while that loads, as it does with the focus anywhere else in them; a
// field to invite someone is emptied first, and the box closed with the next
// Escape. Escape there never reads the room behind (the room's own reads are
// held, so that only Escape could read it). It needs what the `app` suite
// needs; see the README.
import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, goOnUnverified } from './support/homeserver.mjs';
import { openPage, openSettings, settingRow, settingsOf } from './support/openSettings.mjs';
import { installReadControls } from './support/readControls.mjs';
import { inviteField } from './support/invitePeople.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 3) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and three DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const PATIENCE = { timeout: 60_000 };
const SETTLE = 1500;
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
const contact = await device(homeserver, accounts[2]);
// The room behind every dialog, with a message to report and one unread.
const roomId = await me.createRoom({ name: 'Escape Hatch', preset: 'public_chat' });
await friend.join(roomId);
await friend.send(roomId, 'Something to report');
// A pinned message and a mention, for the header's menus.
const pinned = await friend.send(roomId, 'Pinned for the header');
await me.setState(roomId, 'm.room.pinned_events', '', { pinned: [pinned] });
await friend.sendEvent(roomId, 'm.room.message', {
  msgtype: 'm.text',
  body: `${me.userId}: a mention for the header`,
  'm.mentions': { user_ids: [me.userId] },
});
// A space, for its settings.
const spaceId = await me.createRoom({
  name: 'Escape Space',
  preset: 'private_chat',
  creation_content: { type: 'm.space' },
});
await me.setState(spaceId, 'm.space.child', roomId, { via: [me.server] });
// A direct chat with someone not in the room: Invite suggests them.
const chat = await contact.createRoom({
  is_direct: true,
  preset: 'trusted_private_chat',
  invite: [me.userId],
});
await me.join(chat);
await me.setAccountData('m.direct', { [contact.userId]: [chat] });
await contact.send(chat, 'Hello there');

const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'chromium');
const errors = [];
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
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
  await context.addInitScript(installReadControls);
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await goOnUnverified(page);
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();

  const controls = (name, ...args) =>
    page.evaluate(
      ([method, values]) => Reflect.get(window, 'readControls')[method](...values),
      [name, args]
    );
  const roomReads = async () =>
    (await controls('reads')).filter(
      (read) => read.roomId === roomId && read.method === 'room.markRead'
    ).length;
  // What `overlayOpen` (utils/dom.ts) counts: the settings, and anything in
  // the portal but a tooltip.
  const overlays = () =>
    page.evaluate(
      () =>
        Array.from(document.getElementById('portalContainer')?.children ?? []).filter(
          (child) =>
            !child.matches('[role="tooltip"]') &&
            !(child.children.length === 1 && child.firstElementChild?.matches('[role="tooltip"]'))
        ).length +
        document.querySelectorAll('[data-vaul-drawer][data-state="open"], [data-testid="settings"]')
          .length
    );
  const header = page.locator('header').filter({ has: page.getByTestId('room-title') });
  const openRoom = async () => {
    await page.evaluate((id) => {
      window.location.hash = `#/home/${encodeURIComponent(id)}`;
    }, roomId);
    await page.getByText('Something to report').first().waitFor(PATIENCE);
    await pause(SETTLE);
  };
  const fromMenu = async (item) => {
    await header.getByRole('button', { name: 'More options' }).click();
    await page.getByText(item, { exact: true }).last().click();
  };
  const settings = settingsOf(page);

  const cases = {
    Invite: async () => fromMenu('Invite'),
    'Jump to Time': async () => fromMenu('Jump to Time'),
    'Room Settings': async () => {
      await fromMenu('Room Settings');
      await openPage(page, 'Overview', PATIENCE);
    },
    Report: async () => {
      await page.getByText('Something to report').first().click({ button: 'right' });
      await page.getByText('Report', { exact: true }).last().click();
    },
    'Join with Address': async () => {
      await page.getByTestId('create-tab').first().click();
      await page.getByText('Join with an address', { exact: true }).last().click();
    },
    'Add Account': async () => page.getByTestId('add-account-tab').click(),
    'Space Settings': async () => {
      await page
        .getByTestId('client-rail')
        .getByRole('button', { name: 'Escape Space' })
        .first()
        .click({ button: 'right' });
      await page.getByText('Space Settings', { exact: true }).last().click();
      await openPage(page, 'Overview', PATIENCE);
    },
    'emoji board': async () => {
      await page.getByRole('button', { name: /emoji/i }).last().click();
      // Loaded when it is first opened: only then does it take the keys.
      await page.locator('#portalContainer').getByPlaceholder('Search').waitFor(PATIENCE);
    },
  };

  await openRoom();
  await controls('holdReads');
  const results = {};
  {
    // The emoji board also while its code loads, which it does once.
    const readsBefore = await roomReads();
    const code = /\/emoji-board\/EmojiBoard\.tsx/;
    let load = () => {};
    const held = new Promise((resolve) => {
      load = () => resolve(undefined);
    });
    await page.route(code, async (route) => {
      await held;
      await route.continue();
    });
    const asked = page.waitForRequest(code, PATIENCE);
    const button = page.getByRole('button', { name: /emoji/i }).last();
    await button.click();
    await asked;
    assert.equal(await button.getAttribute('aria-pressed'), 'true');
    await page.keyboard.press('Escape');
    await eventually(
      async () => (await button.getAttribute('aria-pressed')) === 'false',
      'the loading emoji board closes on Escape'
    );
    load();
    await pause(SETTLE);
    assert.equal(await overlays(), 0, 'the emoji board came after its Escape');
    assert.equal(await roomReads(), readsBefore, 'Escape read the room behind');
    await page.unroute(code);
    results['emoji board as it loads'] = 'closed';
  }
  for (const [name, open] of Object.entries(cases)) {
    // eslint-disable-next-line no-await-in-loop
    await openRoom();
    // eslint-disable-next-line no-await-in-loop
    const readsBefore = await roomReads();
    // eslint-disable-next-line no-await-in-loop
    await open().catch(async (error) => {
      await page.screenshot({ path: `tmp/dialog-escape-${name.replace(/ /g, '-')}.png` });
      throw error;
    });
    // eslint-disable-next-line no-await-in-loop
    await eventually(async () => (await overlays()) > 0, `${name} opens`);
    const field = page
      .locator(
        ['#portalContainer', '[data-testid="settings"]']
          .flatMap((where) => [
            `${where} input:visible:not([type="checkbox"]):not([type="radio"])`,
            `${where} textarea:visible`,
          ])
          .join(', ')
      )
      .first();
    // eslint-disable-next-line no-await-in-loop
    const hasField = (await field.count()) > 0;
    if (hasField) {
      // eslint-disable-next-line no-await-in-loop
      await field.click();
      assert.ok(
        // eslint-disable-next-line no-await-in-loop
        await field.evaluate((element) => element === document.activeElement),
        `${name}: the field has the focus`
      );
    }
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.press('Escape');
    // eslint-disable-next-line no-await-in-loop
    await eventually(async () => (await overlays()) === 0, `${name} closes on Escape`).catch(
      async (error) => {
        await page.screenshot({ path: `tmp/dialog-escape-${name.replace(/ /g, '-')}.png` });
        throw error;
      }
    );
    // eslint-disable-next-line no-await-in-loop
    await pause(SETTLE);
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await roomReads(), readsBefore, `${name}: Escape read the room behind`);
    results[name] = hasField ? 'closed from its field' : 'closed';
  }

  // The room's menu closes on Escape, with the focus still on the button that
  // opened it (its tooltip takes Escape too) and after a click inside; at
  // phone width it is a sheet. So do the pinned messages and the mentions,
  // which stand beside the room or, at phone width, over it.
  const headerMenus = {
    'Pinned Messages': /^Pinned messages(, \d+)?$/i,
    'Recent Mentions': /^Recent Mentions$/i,
    'More options': /^More options$/,
  };
  for (const width of [1280, 390]) {
    // eslint-disable-next-line no-await-in-loop
    await page.setViewportSize({ width, height: 860 });
    for (const [menu, button] of Object.entries(headerMenus)) {
      for (const inside of [false, true]) {
        const label = `${menu} at ${width} px${inside ? ', after a click inside' : ''}`;
        // eslint-disable-next-line no-await-in-loop
        await openRoom();
        // eslint-disable-next-line no-await-in-loop
        const readsBefore = await roomReads();
        // On a phone, Pinned Messages and Recent Mentions are the first
        // entries of the room's menu, which gives way to them.
        const fromPhoneMenu = width < 750 && menu !== 'More options';
        const list = page.getByRole('complementary', { name: menu });
        const shown = menu === 'More options' ? overlays : () => list.count();
        // eslint-disable-next-line no-await-in-loop
        await header
          .getByRole('button', { name: fromPhoneMenu ? /^More options$/ : button })
          .first()
          .click();
        if (fromPhoneMenu) {
          // eslint-disable-next-line no-await-in-loop
          await page
            .getByTestId(menu === 'Pinned Messages' ? 'room-menu-pinned' : 'room-menu-mentions')
            .click();
          // eslint-disable-next-line no-await-in-loop
          await page.getByText('Mark as Read', { exact: true }).waitFor({ state: 'detached' });
        }
        // eslint-disable-next-line no-await-in-loop
        await eventually(async () => (await shown()) > 0, `${label} opens`);
        if (inside) {
          const menuSurface = page.locator(
            width === 390 ? '[data-vaul-drawer][data-state="open"]' : '#portalContainer'
          );
          if (menu === 'More options') {
            // Click the menu's padding without activating a button. By its
            // place: Firefox takes the corner for the menu's, not its list's.
            const markAsRead = menuSurface.locator('button').filter({ hasText: /^Mark as Read$/ });
            // Once it stands still: on a phone the menu slides in.
            let point = { x: -1, y: -1 };
            // eslint-disable-next-line no-await-in-loop, no-loop-func
            await eventually(async () => {
              const corner = await markAsRead.locator('..').boundingBox(PATIENCE);
              const last = point;
              point = { x: corner.x + 2, y: corner.y + 2 };
              await pause(100);
              return last.x === point.x && last.y === point.y;
            }, `${label} stands still`);
            // eslint-disable-next-line no-await-in-loop
            const hit = await page.evaluate(({ x, y }) => {
              const element = document.elementFromPoint(x, y);
              if (element?.closest('button')) return 'a button';
              return element?.closest('#portalContainer, [data-vaul-drawer]')
                ? 'the menu'
                : 'the page';
            }, point);
            assert.equal(hit, 'the menu', `${label}: what the click reaches`);
            // eslint-disable-next-line no-await-in-loop
            await page.mouse.click(point.x, point.y);
          } else {
            // eslint-disable-next-line no-await-in-loop
            await list.getByRole('heading', { name: menu }).click(PATIENCE);
          }
          // eslint-disable-next-line no-await-in-loop
          await pause(300);
          // eslint-disable-next-line no-await-in-loop
          assert.ok((await shown()) > 0, `${label}: the click inside left it open`);
        }
        // eslint-disable-next-line no-await-in-loop
        await page.keyboard.press('Escape');
        // eslint-disable-next-line no-await-in-loop
        await eventually(async () => (await shown()) === 0, `${label} closes on Escape`);
        // eslint-disable-next-line no-await-in-loop
        await pause(SETTLE);
        // eslint-disable-next-line no-await-in-loop
        assert.equal(await roomReads(), readsBefore, `${label}: Escape read the room behind`);
        results[label] = 'closed';
      }
    }
  }
  await page.setViewportSize({ width: 1280, height: 860 });

  // Escape never throws away what was typed: from a field the user typed
  // into, the dialog stays with the text (the field may clear a selection or
  // its own list there); with the focus out of the field, Escape closes it.
  const leaveField = () =>
    page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
  // An Escape that cancels an input method's composition belongs to it too.
  await openRoom();
  await cases.Report();
  const reason = page
    .locator('#portalContainer')
    .getByRole('textbox', { name: 'Reason', exact: true });
  await reason.waitFor(PATIENCE);
  await reason.fill('Spam with a long reason');
  await reason.evaluate((field) => {
    field.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true })
    );
    const late = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
    Object.defineProperty(late, 'keyCode', { value: 229 });
    field.dispatchEvent(late);
  });
  await pause(SETTLE);
  assert.equal(await reason.inputValue(), 'Spam with a long reason', 'composition Escape kept');
  await page.keyboard.press('Escape');
  await pause(SETTLE);
  assert.equal(await reason.inputValue(), 'Spam with a long reason', 'a plain Escape kept it');
  await leaveField();
  await page.keyboard.press('Escape');
  await eventually(async () => (await overlays()) === 0, 'Report closes from outside the field');
  results['typed Report reason'] = 'kept through composition and plain Escapes';

  // Inviting: the first Escape empties the field, the next closes the box. One
  // in a written reason goes back to the field, with the reason kept.
  await openRoom();
  await fromMenu('Invite');
  const people = inviteField(page);
  await people.waitFor(PATIENCE);
  await people.pressSequentially(contact.userId.slice(1, 8), { delay: 50 });
  await page.getByRole('option', { name: new RegExp(contact.userId) }).waitFor(PATIENCE);
  await page.keyboard.press('Enter');
  const why = page.getByPlaceholder('Reason (optional)');
  await why.fill('For the hatch');
  await page.keyboard.press('Escape');
  await pause(SETTLE);
  assert.equal(await why.inputValue(), 'For the hatch', 'the reason was kept');
  await people.pressSequentially('someone', { delay: 50 });
  await page.keyboard.press('Escape');
  await pause(SETTLE);
  assert.equal(await people.inputValue(), '', 'the first Escape emptied the field');
  assert.ok((await overlays()) > 0, 'and no more');
  await page.keyboard.press('Escape');
  await eventually(async () => (await overlays()) === 0, 'Invite closes with the next');
  results['Invite field'] = 'emptied first, closed with the next Escape';

  // The editors with unsaved text: Escape with part of the text selected
  // keeps Settings and the text.
  const stateEditor = page.getByTestId('json-dialog');
  const editors = {
    'room topic': {
      open: async () => {
        await openRoom();
        await fromMenu('Room Settings');
        await openPage(page, 'Overview', PATIENCE);
      },
      field: settings.getByRole('textbox', { name: 'Topic of the room', exact: true }),
    },
    'display name': {
      open: async () => openSettings(page, 'Account', PATIENCE),
      field: settingRow(page, 'displayName').getByRole('textbox'),
    },
    'room state editor': {
      open: async () => {
        await openRoom();
        await openSettings(page, 'About', PATIENCE);
        const developer = settingRow(page, 'developer').getByRole('switch');
        if ((await developer.getAttribute('aria-checked')) !== 'true') await developer.click();
        await page.keyboard.press('Escape');
        await settings.waitFor({ state: 'detached', ...PATIENCE });
        await fromMenu('Room Settings');
        await openPage(page, 'Advanced', PATIENCE);
        await settings.getByRole('button', { name: 'Show the state events' }).click(PATIENCE);
        await settings.getByRole('button', { name: 'm.room.name', exact: true }).click(PATIENCE);
      },
      field: stateEditor.getByRole('textbox', { name: 'Content' }),
    },
  };
  for (const [name, editor] of Object.entries(editors)) {
    // eslint-disable-next-line no-await-in-loop
    await editor.open();
    const { field } = editor;
    // eslint-disable-next-line no-await-in-loop
    await field.waitFor(PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    await field.click();
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.press('End');
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.type(' unsaved words');
    // eslint-disable-next-line no-await-in-loop
    const typed = await field.inputValue();
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.press('Shift+ArrowLeft');
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.press('Shift+ArrowLeft');
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.press('Escape');
    // eslint-disable-next-line no-await-in-loop
    await pause(SETTLE);
    // eslint-disable-next-line no-await-in-loop
    assert.ok((await overlays()) > 0, `${name}: Escape closed Settings`);
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await field.inputValue(), typed, `${name}: Escape threw the text away`);
    if (name === 'room state editor') {
      // A save the editor refuses (the text is not JSON any more) leaves the
      // text unsaved: the focus back in it, Escape still keeps it.
      // eslint-disable-next-line no-await-in-loop
      await stateEditor.getByRole('button', { name: 'Save', exact: true }).click();
      // eslint-disable-next-line no-await-in-loop
      await pause(SETTLE);
      // eslint-disable-next-line no-await-in-loop
      await field.click();
      // eslint-disable-next-line no-await-in-loop
      await page.keyboard.press('Escape');
      // eslint-disable-next-line no-await-in-loop
      await pause(SETTLE);
      // eslint-disable-next-line no-await-in-loop
      assert.ok((await overlays()) > 0, `${name}: Escape after a refused save closed Settings`);
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await field.inputValue(), typed, `${name}: a refused save lost the text`);
    }
    if (name === 'display name') {
      // A save that is accepted: the text is saved, and Escape in the field
      // closes Settings.
      // eslint-disable-next-line no-await-in-loop
      await settingRow(page, 'displayName').getByRole('button', { name: 'Save' }).click();
      // eslint-disable-next-line no-await-in-loop
      await eventually(
        async () =>
          (await me.get(`/profile/${encodeURIComponent(me.userId)}/displayname`)).displayname ===
          typed,
        `${name}: the homeserver took the new name`
      );
      // eslint-disable-next-line no-await-in-loop
      await pause(SETTLE);
      // eslint-disable-next-line no-await-in-loop
      await field.click();
      // eslint-disable-next-line no-await-in-loop
      await page.keyboard.press('Escape');
      // eslint-disable-next-line no-await-in-loop
      await eventually(
        async () => (await overlays()) === 0,
        `${name}: Escape after an accepted save keeps Settings open`
      );
      results[name] = 'kept until saved, then Escape closes';
      // eslint-disable-next-line no-continue
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    await leaveField();
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.press('Escape');
    if (name === 'room state editor') {
      // The editor alone; the settings under it close with the next one.
      // eslint-disable-next-line no-await-in-loop
      await stateEditor.waitFor({ state: 'detached', ...PATIENCE });
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await settings.count(), 1, `${name}: Escape closed the settings with it`);
      // eslint-disable-next-line no-await-in-loop
      await page.keyboard.press('Escape');
    }
    // eslint-disable-next-line no-await-in-loop
    await eventually(
      async () => (await overlays()) === 0,
      `${name}: closes from outside the field`
    );
    results[name] = 'kept with its unsaved text';
  }
  await controls('releaseReads');

  assert.deepEqual(errors, []);
  console.log(JSON.stringify(results));
  await context.close();
} finally {
  await browser.close();
}

/** Waits until `check` returns true, or fails with `what`. */
async function eventually(check, what) {
  const until = Date.now() + PATIENCE.timeout;
  // eslint-disable-next-line no-restricted-syntax
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    if (await check()) return;
    assert.ok(Date.now() < until, what);
    // eslint-disable-next-line no-await-in-loop
    await pause(200);
  }
}
