// The ways into the settings and out of them, in the whole app on the mock
// backend: the gear, the menus of rooms and spaces, and what leads there from
// elsewhere, on a computer and on a phone, where a menu's own step back must
// not take the settings along.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const PIER = 'See you at the pier';
const GUILD = /^Makers Guild/;

await mainViewSuite((define) => {
  /** A check with the settings' own parts at hand, on a computer and on a phone. */
  const check = (name, run, { views = ['computer', 'phone'], ...options } = {}) =>
    views.forEach((kind) => {
      const phone = kind === 'phone';
      define(`${name} (${kind})`, { ...options, phone }, async (view) => {
        const { page } = view;
        const settings = page.getByTestId('settings');
        const address = () => page.evaluate(() => window.location.hash);
        const press = (locator) => (phone ? locator.tap() : locator.click());
        /** Waits for a page of the settings, and leaves it the way it was opened. */
        const opens = async (heading, whose) => {
          await settings.getByRole('heading', { level: 1, name: heading, exact: true }).waitFor();
          if (whose) await settings.getByText(whose, { exact: true }).first().waitFor();
          // Whatever closed to open them does not take them along.
          await page.waitForTimeout(400);
          assert.equal(await settings.count(), 1, 'they stay open');
        };
        const back = async (to) => {
          await page.goBack();
          await settings.waitFor({ state: 'detached' });
          assert.equal(await address(), to, 'Back leads to where they were opened');
        };
        await run({ ...view, view, page, phone, settings, address, press, opens, back });
      });
    });

  /** Opens the menu of a room or a space in a list: a phone turns a long press into this. */
  const menuOf = async ({ page, press }, entry, item) => {
    await entry.click({ button: 'right' });
    const button = page.getByRole('button', { name: item, exact: true });
    await button.waitFor();
    // A sheet comes up first.
    await page.waitForTimeout(400);
    await press(button);
  };

  check('the gear opens them over the page, and closes them', async (at) => {
    const { view, page, phone, settings, address, press } = at;
    const gear = view.button('Settings');
    const before = await address();
    await press(gear);
    await settings.waitFor();
    if (phone) {
      await settings.getByText('Notifications', { exact: true }).tap();
      await settings.getByRole('heading', { level: 1, name: 'Notifications' }).waitFor();
      await page.goBack();
      await settings.getByRole('navigation', { name: 'Settings' }).waitFor();
      await page.goBack();
    } else {
      await settings.getByRole('heading', { level: 1, name: 'Account' }).waitFor();
      assert.equal(await gear.getAttribute('aria-pressed'), 'true');
      await gear.click();
    }
    await settings.waitFor({ state: 'detached' });
    assert.equal(await address(), before);
  });

  // As on a slow device: nothing is drawn between the two presses. The second
  // comes in the same moment, or once the first has changed the address.
  const TWICE = {
    'at once': (one) => {
      one.click();
      one.click();
    },
    'after the address changed': async (one) => {
      const { key } = window.history.state ?? {};
      let again = () => {
        again = undefined;
        one.click();
      };
      window.addEventListener('popstate', () => again?.(), { once: true });
      one.click();
      for (let i = 0; i < 1000 && again; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await null;
        if (window.history.state?.key !== key) again?.();
      }
    },
  };
  Object.entries(TWICE).forEach(([when, twice]) =>
    check(
      `a press that comes again before the first one shows is one step, ${when}`,
      async (at) => {
        const { view, page, phone, settings, address, press } = at;
        if (!phone) {
          await press(view.row('Harbor Plans'));
          await view.sees(view.message(PIER));
        }
        const before = await address();
        const closes = async () => {
          await settings.waitFor({ state: 'detached' });
          await page.waitForTimeout(400);
          assert.equal(await address(), before, 'closed once, to the page under them');
        };
        const first = phone
          ? settings.getByRole('navigation', { name: 'Settings' })
          : settings.getByRole('heading', { level: 1, name: 'Account' });
        const close = settings.getByRole('button', { name: 'Close settings' });

        await view.button('Settings').evaluate(twice);
        await first.waitFor();
        await press(close);
        await closes();

        await press(view.button('Settings'));
        await first.waitFor();
        if (phone) {
          await settings
            .getByRole('button', { name: 'Notifications', exact: true })
            .evaluate(twice);
          await settings.getByRole('heading', { level: 1, name: 'Notifications' }).waitFor();
          await page.goBack();
          await first.waitFor();
        }
        await close.evaluate(twice);
        await closes();
      }
    )
  );

  check('a room’s menu in the list opens its settings', async (at) => {
    const before = await at.address();
    await at.view.row('Harbor Plans').waitFor();
    await menuOf(at, at.view.row('Harbor Plans'), 'Room Settings');
    if (at.phone) {
      await at.settings.getByText('Harbor Plans', { exact: true }).first().waitFor();
      await at.page.waitForTimeout(400);
      assert.equal(await at.settings.count(), 1, 'they stay open');
    } else await at.opens('Overview', 'Harbor Plans');
    await at.back(before);
  });

  check('the menu above a room opens its settings', async (at) => {
    const { view, press } = at;
    await press(view.row('Harbor Plans'));
    await view.sees(view.message(PIER));
    const before = await at.address();
    await press(view.button('More options'));
    await at.page.waitForTimeout(400);
    await press(at.page.getByRole('button', { name: 'Room Settings', exact: true }));
    await at.settings.getByText('Harbor Plans', { exact: true }).first().waitFor();
    await at.page.waitForTimeout(400);
    assert.equal(await at.settings.count(), 1, 'they stay open');
    await at.back(before);
    await view.sees(view.message(PIER));
  });

  check('a space’s own menu and its picture’s open its settings', async (at) => {
    const { page, view, press, settings } = at;
    const guild = page.getByRole('button', { name: GUILD }).first();
    await guild.waitFor();
    const home = await at.address();
    await menuOf(at, guild, 'Space Settings');
    await settings.getByText('Makers Guild', { exact: true }).first().waitFor();
    await page.waitForTimeout(400);
    assert.equal(await settings.count(), 1, 'they stay open');
    await at.back(home);

    await press(guild);
    await view.button('Space options').waitFor();
    const space = await at.address();
    await press(view.button('Space options'));
    await page.waitForTimeout(400);
    await press(page.getByRole('button', { name: 'Space Settings', exact: true }));
    await settings.getByText('Makers Guild', { exact: true }).first().waitFor();
    await page.waitForTimeout(400);
    assert.equal(await settings.count(), 1, 'they stay open');
    await at.back(space);
  });

  check(
    'Escape leaves them, and the room under them takes the next keys',
    async (at) => {
      const { page, view, settings } = at;
      await view.openRoom('Harbor Plans');
      await view.message(PIER).waitFor();
      await view.composer.click();
      await page.keyboard.type('Half a line');
      await view.button('Settings').click();
      await settings.getByRole('heading', { level: 1, name: 'Account' }).waitFor();
      await page.keyboard.type('nothing');
      await page.keyboard.press('Escape');
      await settings.waitFor({ state: 'detached' });
      await eventually(() => view.composer.innerText(), 'Half a line');
      await view.ready();
      await page.keyboard.type(' more');
      await eventually(() => view.composer.innerText(), 'Half a line more');
      // Who went there with the keys is back at the gear.
      await view.button('Settings').focus();
      // By the keys: not every browser takes a script's focus for theirs.
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Enter');
      await settings.waitFor();
      await page.keyboard.press('Escape');
      await settings.waitFor({ state: 'detached' });
      await eventually(
        () => view.button('Settings').evaluate((gear) => gear === document.activeElement),
        true
      );
    },
    { views: ['computer'] }
  );

  check(
    'the menu of someone’s card leads to the room’s permissions',
    async (at) => {
      const { page, view } = at;
      await view.openRoom('Harbor Plans');
      await view.message(PIER).waitFor();
      const before = await at.address();
      await page.getByRole('button', { name: 'Dov Ashby', exact: true }).click();
      await view.over.getByRole('button', { name: 'More about Dov Ashby' }).click();
      await page.getByRole('menuitem', { name: 'Permissions', exact: true }).click();
      await at.opens('Permissions', 'Harbor Plans');
      await at.back(before);
    },
    { views: ['computer'] }
  );
});
