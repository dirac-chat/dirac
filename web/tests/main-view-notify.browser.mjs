// What a room notifies about, set from its menu in the whole app, on the mock
// backend: the menu beside the menu with a mouse and with the keyboard, the
// page of the settings with a finger, and what each choice says that it does.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const ATTIC = '!attic:example.org';
const TABLET = {
  viewport: { width: 1180, height: 820 },
  userAgent:
    'Mozilla/5.0 (Linux; Android 15; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
};
const CHOICES = ['Usual', 'Sound', 'Silent', 'Unread', 'Nothing'];

/** The menu of a room's row, and of it what this suite is about. */
const menusOf = (view, room = 'Attic') => {
  const { page, over } = view;
  const row = over.getByRole('button', { name: /^Notifications/ });
  const menu = over.getByRole('menu', { name: 'Notifications' });
  const group = (name) => menu.getByRole('group', { name, exact: true });
  const option = (name, choice) =>
    group(name).getByRole('menuitemradio', { name: new RegExp(`^${choice}`) });
  return {
    row,
    menu,
    option,
    /** Opens the room's menu, and leaves the pointer beside it. */
    open: async () => {
      await view.row(room).click({ button: 'right' });
      await row.waitFor();
    },
    isOpen: async () => (await menu.count()) === 1,
    /** The role and the words of what has the focus. */
    focused: () =>
      page.evaluate(() => {
        const { activeElement: it } = document;
        return `${it?.getAttribute('role') ?? it?.localName} ${it?.innerText.split('\n')[0]}`;
      }),
  };
};
const middle = async (locator) => {
  const { x, y, width, height } = await locator.boundingBox();
  return { x: x + width / 2, y: y + height / 2 };
};
/** The icon in front of each of these, as it is drawn. */
const iconsOf = (all) =>
  all.evaluateAll((them) => them.map((one) => one.querySelector('svg')?.innerHTML ?? null));

await mainViewSuite((check) => {
  check('the pointer opens it on its row, and another row closes it', {}, async (view) => {
    const { page, over } = view;
    const { row, menu, open, isOpen } = menusOf(view);
    await open();
    const at = await middle(row);
    const next = await middle(over.getByRole('button', { name: 'Copy Link', exact: true }));
    // On its way over the row the pointer opens nothing.
    await Promise.all([page.mouse.move(at.x, at.y), page.mouse.move(next.x, next.y)]);
    await page.waitForTimeout(400);
    assert.equal(await isOpen(), false);

    await page.mouse.move(at.x, at.y);
    await menu.waitFor();
    await page.mouse.move(next.x, next.y);
    await page.mouse.move(next.x - 3, next.y);
    await menu.waitFor({ state: 'detached' });

    // While it is open, one press on another row does what that says.
    await page.mouse.move(at.x, at.y);
    await menu.waitFor();
    await over.getByRole('button', { name: 'Load media manually', exact: true }).click();
    await row.waitFor({ state: 'detached' });
    assert.equal(await isOpen(), false);
  });

  check('the straight way to its last choice keeps it open', {}, async (view) => {
    const { page } = view;
    const { row, menu, option, open, isOpen } = menusOf(view);
    await open();
    const from = await middle(row);
    const glide = async (steps, pause) => {
      await page.mouse.move(from.x, from.y);
      await menu.waitFor();
      const last = await option('Mentions and keywords', 'Nothing').boundingBox();
      const to = { x: last.x + 20, y: last.y + last.height / 2 };
      // The menu closes when the pointer rests on another row. The page itself
      // moves it, by the clock that closes the menu: however slow the machine
      // is, no pause between two steps is then a rest.
      await page.evaluate(
        async ([start, end, count, wait]) => {
          let at = start;
          for (let step = 1; step <= count; step += 1) {
            const part = step / count;
            const next = {
              x: Math.round(start.x + (end.x - start.x) * part),
              y: Math.round(start.y + (end.y - start.y) * part),
            };
            document.elementFromPoint(next.x, next.y).dispatchEvent(
              new PointerEvent('pointermove', {
                bubbles: true,
                pointerType: 'mouse',
                clientX: next.x,
                clientY: next.y,
                movementX: next.x - Math.round(at.x),
                movementY: next.y - Math.round(at.y),
              })
            );
            at = next;
            await new Promise((resolve) => {
              setTimeout(resolve, wait);
            });
          }
        },
        [from, to, steps, pause]
      );
      await page.mouse.move(to.x, to.y);
      await page.waitForTimeout(500);
      assert.equal(await isOpen(), true, `in ${steps} steps of ${pause} ms`);
    };
    await glide(10, 10);
    await glide(24, 60);
  });

  check('each choice says beside it what it does, and nothing moves', {}, async (view) => {
    const { over } = view;
    const { row, menu, option, open } = menusOf(view);
    await open();
    await row.hover();
    await menu.waitFor();
    const all = menu.locator('[role^="menuitem"]');
    assert.equal(await all.count(), 12);
    const stands = async () => [await menu.boundingBox(), await row.boundingBox()];
    const first = await stands();
    const told = [];
    for (let index = 0; index < 12; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      await all.nth(index).hover();
      // eslint-disable-next-line no-await-in-loop
      const words = await all.nth(index).getAttribute('aria-description');
      told.push(words);
      // eslint-disable-next-line no-await-in-loop
      await over.getByText(words, { exact: true }).waitFor();
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await stands(), first, words);
    }
    assert.equal(new Set(told).size, 12, 'no two say the same');
    assert.equal(told[1], 'Follow your default for rooms.');
    assert.equal(await option('Any message', 'Usual').getAttribute('aria-checked'), 'true');
  });

  const attic = { at: `/home/${ATTIC}` };
  check('a choice holds at once, and the row says it', attic, async (view) => {
    const { page } = view;
    const { row, menu, option } = menusOf(view);
    const says = async () => (await row.innerText()).replace(/\s+/g, ' ').trim();
    await view.button('More options').click();
    assert.equal(await says(), 'Notifications');
    await row.click();
    await option('Any message', 'Silent').click();
    await option('Any message', 'Silent').and(page.locator('[aria-checked=true]')).waitFor();
    await eventually(says, 'Notifications Silent');
    await option('Any message', 'Usual').click();
    await eventually(says, 'Notifications');
    await option('Mentions and keywords', 'Nothing').click();
    await eventually(says, 'Notifications Custom');
    await menu.getByRole('menuitemcheckbox', { name: 'Mute this room' }).click();
    await eventually(says, 'Notifications Muted');
    // Muted, the room has no use for the rest.
    assert.equal(await menu.locator('[role^="menuitem"]:disabled').count(), 11);
    await view.askedFor('notifications.muteRoom', { roomId: ATTIC, muted: true });
  });

  check('the keyboard opens it, goes through it and back', {}, async (view) => {
    const { page, over } = view;
    const { row, menu, option, open, isOpen, focused } = menusOf(view);
    await open();
    await row.focus();
    await page.keyboard.press('ArrowRight');
    await menu.waitFor();
    // On what is chosen.
    await eventually(focused, 'menuitemradio Usual');
    await page.keyboard.press('ArrowDown');
    await eventually(focused, 'menuitemradio Sound');
    await over
      .getByText('Get a notification with sound and a red unread count.', { exact: true })
      .waitFor();
    await page.keyboard.press('Enter');
    await option('Any message', 'Sound').and(page.locator('[aria-checked=true]')).waitFor();
    await page.keyboard.press('ArrowLeft');
    await menu.waitFor({ state: 'detached' });
    await eventually(focused, 'button Notifications');

    await page.keyboard.press('Enter');
    await menu.waitFor();
    await eventually(focused, 'menuitemradio Sound');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    assert.equal(await row.count(), 1, 'the room’s menu stays');
    assert.equal(await isOpen(), false);
  });

  const local = { settings: { syncRoomNotificationOverrides: false } };
  check('a device that keeps it to itself says so of the mute', local, async (view) => {
    const { row, menu, open } = menusOf(view);
    await open();
    await row.click();
    const mute = menu.getByRole('menuitemcheckbox', { name: 'Mute this room' });
    assert.equal(
      await mute.getAttribute('aria-description'),
      'No alerts or unread marks here. Unmuting also lifts any mute on your account.'
    );
  });

  check(
    'the page has the icons of the menu, and each choice says what it does',
    {},
    async (view) => {
      const { page, over } = view;
      const { row, menu, open } = menusOf(view, 'Dov Ashby');
      await open();
      await row.click();
      await menu.waitFor();
      const inMenu = await iconsOf(menu.locator('[role^="menuitem"]'));
      assert.ok(inMenu.every(Boolean));
      await page.keyboard.press('Escape');
      await over.getByRole('button', { name: 'Room Settings', exact: true }).click();
      const settings = page.getByTestId('settings-page');
      await settings.waitFor();
      await page
        .getByRole('navigation')
        .getByRole('button', { name: 'Notifications', exact: true })
        .click();
      const mute = settings.locator('label', { hasText: 'Mute this room' });
      await mute.waitFor();
      const inPage = [
        ...(await iconsOf(mute)),
        ...(await iconsOf(settings.getByRole('radio'))),
        ...(await iconsOf(settings.locator('label', { hasText: 'Let @room notify you' }))),
      ];
      assert.deepEqual(inPage, inMenu);
      await settings
        .getByText('Follow your default for direct messages.', { exact: true })
        .waitFor();
      await mute.getByText(/Calls won’t ring/).waitFor();
    }
  );

  const byFinger = async (view) => {
    const { page } = view;
    await view.button('More options').tap();
    await page.getByRole('button', { name: /^Notifications/ }).tap();
    const settings = page.getByTestId('settings-page');
    await settings.getByRole('radio').first().waitFor();
    assert.equal(await page.getByRole('menu', { name: 'Notifications' }).count(), 0);
    await view.button('Leave Room').waitFor({ state: 'detached' });
    const names = await settings
      .getByRole('radiogroup', { name: 'Any message', exact: true })
      .getByRole('radio')
      .evaluateAll((all) => all.map((one) => one.getAttribute('aria-label')));
    assert.deepEqual(
      names.map((name) => name.split(',')[0]),
      CHOICES
    );
    await settings.getByText('See a red count without an alert.', { exact: true }).waitFor();
    await settings.getByRole('radio', { name: 'Silent', exact: true }).first().tap();
    await settings.getByRole('radio', { name: 'Silent', exact: true, checked: true }).waitFor();
  };
  check('a finger gets the page on a phone', { ...attic, phone: true }, byFinger);
  const tablet = { ...attic, phone: true, screen: TABLET };
  check('a finger gets the page on a wide tablet', tablet, byFinger);
});
