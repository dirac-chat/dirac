// Every menu that opens beside something, in a low window, in a small one and
// with large text, in the whole app on the mock backend: all of it is in the
// window, and each of its entries can be reached and pressed, by scrolling
// where there is not room for all.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const at = '/home/!harbor:example.org';
const TIDES = 'High tide is at noon';
const ANOTHER = ['addAccount', { account: '@robin:work.example', displayName: 'Robin at Work' }];
const WINDOWS = {
  'a low window': { width: 1280, height: 390 },
  'a small window': { width: 860, height: 280 },
  'large text': { width: 1280, height: 600, zoom: 150 },
};

const right = { button: 'right' };
const tile = (view, name) =>
  view.page.getByRole('button', { name: new RegExp(`^${name}`) }).first();
/** What opens each menu. */
const MENUS = {
  'a message': (view) => view.message(TIDES).last().click(right),
  'the emoji for a reaction': async (view) => {
    await view.message(TIDES).last().click(right);
    await view.button('Add Reaction').click();
  },
  'the emoji for a message': (view) => view.button('Emoji').last().click(),
  'the room': (view) => view.button('More options').first().click(),
  'the notifications of a room': async (view) => {
    await view.button('More options').first().click();
    await view.page
      .getByRole('button', { name: /^Notifications/ })
      .last()
      .click();
    await view.page.getByRole('menu', { name: 'Notifications' }).waitFor();
  },
  'a room of the list': (view) => view.row('Garden Club').click(right),
  'a person of the list': (view) => view.row('Ada Quill').click(right),
  'the list': (view) => view.button('Home options').click(),
  'adding a room': (view) => view.button('Add a room').click(),
  'the open account': (view) => tile(view, 'Robin Vale: Home').click(right),
  'another account': (view) => tile(view, 'Robin at Work: Home').click(right),
  'a space': (view) => tile(view, 'Makers Guild').click(right),
  Add: (view) => view.button('Add').first().click(),
  'a person': async (view) => {
    await view.button('Profile of Ada Quill').last().click();
    await view.button('More about Ada Quill').click();
  },
  'which members show': (view) => view.button('Filter: Joined').click(),
  'the order of the members': (view) => view.page.getByRole('button', { name: /^Sort/ }).click(),
  'the moment to go to': async (view) => {
    await view.button('More options').first().click();
    await view.button('Jump to Time').click();
    await view.page.getByRole('button', { name: /^Date / }).click();
  },
};
/** The list of members is beside the room only where there is room for it. */
const BESIDE = ['which members show', 'the order of the members'];

/** The menus that are open, the last one on top: what is wrong with each. */
const wrong = (page) =>
  page.evaluate(() => {
    const menus = [...document.querySelectorAll('#portalContainer > div > div > *')].filter(
      (one) => one.getBoundingClientRect().width > 0
    );
    const faults = [];
    menus.forEach((menu) => {
      const { left, top, right: end, bottom } = menu.getBoundingClientRect();
      if (left < 0 || top < 0 || end > window.innerWidth || bottom > window.innerHeight)
        faults.push(`it sticks out: ${[left, top, end, bottom].map(Math.round)}`);
    });
    const last = menus.at(-1);
    if (!last) return ['no menu is open'];
    const entries = [...last.querySelectorAll('button, [role^="menuitem"], input')].filter(
      (one) => one.getClientRects().length > 0
    );
    if (!entries.length) faults.push('it has no entries');
    entries.forEach((entry) => {
      // In the middle: the name of a group of emoji lies over its first row.
      entry.scrollIntoView({ block: 'center', inline: 'nearest' });
      const { x, y, width, height } = entry.getBoundingClientRect();
      const there = document.elementFromPoint(x + width / 2, y + height / 2);
      if (!entry.contains(there))
        faults.push(`out of reach: ${entry.getAttribute('aria-label') ?? entry.textContent}`);
    });
    return faults;
  });

await mainViewSuite((check) => {
  Object.entries(WINDOWS).forEach(([where, { zoom, ...viewport }]) =>
    Object.entries(MENUS).forEach(([what, open]) => {
      if (BESIDE.includes(what) && viewport.width < 1200) return;
      const options = {
        at,
        screen: { viewport },
        world: [ANOTHER],
        settings: zoom ? { pageZoom: zoom } : {},
      };
      check(`${what}, in ${where}`, options, async (view) => {
        const { page } = view;
        await view.message(TIDES).last().waitFor();
        await open(view);
        // The emoji come after their board.
        await eventually(() => wrong(page), []);
        await page.waitForTimeout(300);
        assert.deepEqual(await wrong(page), []);
      });
    })
  );
});
