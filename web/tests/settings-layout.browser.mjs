// The settings over the page they were opened from, in the whole app on the
// mock backend: at the widths where the layout is another one, the rail, the
// list and the page keep their place, their content and how far they were
// scrolled while the settings stand over them, and every way out leads back.
// In a window with little height every entry of their menu can be reached.
//
// SETTINGS_LAYOUT_SHOTS is a directory to leave pictures in.
import assert from 'node:assert/strict';
import path from 'node:path';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const TRAIL = '!trail:example.org';
const at = `/home/${TRAIL}/`;
const ROOMS = 40;
const DRAFT = 'Half a line';
const shots = process.env.SETTINGS_LAYOUT_SHOTS;
const engine = process.env.MAIN_VIEW_TEST_BROWSER ?? 'msedge';

const sized = (width, height = 800) => ({ screen: { viewport: { width, height } } });
/** Firefox has no phones: there it is a window as narrow as one. */
const PHONE = engine === 'firefox' ? sized(390, 780) : { phone: true };

/** Enough rooms that their list scrolls. */
const fill = async (view) => {
  await view.row('Harbor Plans').waitFor({ state: 'attached' });
  await Promise.all(
    Array.from({ length: ROOMS }, (_, index) =>
      view.world('addRoom', {
        roomId: `!more${index}:example.org`,
        name: `Workshop ${String(index).padStart(2, '0')}`,
        membership: 'joined',
      })
    )
  );
  await view.row('Workshop 05').waitFor({ state: 'attached' });
};

/** Remembers the elements of the rail, the list, the messages and the message box. */
const remember = (view) =>
  view.page.evaluate(() => {
    const scrollerOf = (element) => {
      let node = element;
      while (node && !/auto|scroll/.test(getComputedStyle(node).overflowY)) {
        node = node.parentElement;
      }
      return node;
    };
    const find = {
      rail: () => document.querySelector('[data-testid="client-rail"]'),
      list: () => scrollerOf(document.querySelector('[data-testid="home-invites"]')),
      timeline: () => document.querySelector('[data-testid="timeline"]'),
      messages: () => scrollerOf(document.querySelector('[data-testid="timeline"]')),
      composer: () => document.querySelector('[data-editable-name="RoomInput"]'),
    };
    window.layoutParts = Object.fromEntries(
      Object.entries(find).map(([name, get]) => [name, get()])
    );
    window.layoutNow = () =>
      Object.fromEntries(
        Object.entries(window.layoutParts).map(([name, element]) => {
          // What is drawn anew is another element, and this one is gone.
          if (!element?.isConnected) return [name, 'gone'];
          const { x, y, width, height } = element.getBoundingClientRect();
          return [
            name,
            {
              place: [x, y, width, height].map(Math.round),
              scrolled: Math.round(element.scrollTop),
            },
          ];
        })
      );
  });
const parts = (view) => view.page.evaluate(() => window.layoutNow());

/** Every element that holds the middle of a grid of points, by the part it is in. */
const onTop = (view) =>
  view.page.evaluate(() => {
    const found = { settings: 0, rail: 0, list: 0, other: 0 };
    const settings = document.querySelector('[data-testid="settings"]');
    for (let x = 4; x < window.innerWidth; x += 24) {
      for (let y = 4; y < window.innerHeight; y += 24) {
        const element = document.elementFromPoint(x, y);
        if (settings?.contains(element)) found.settings += 1;
        else if (window.layoutParts.rail?.contains(element)) found.rail += 1;
        else if (window.layoutParts.list?.contains(element)) found.list += 1;
        else found.other += 1;
      }
    }
    return found;
  });

const boxOf = async (locator) => {
  const { x, y, width, height } = await locator.boundingBox();
  return [x, y, x + width, y + height].map(Math.round);
};
const addressOf = (view) => view.page.evaluate(() => window.location.hash);
const picture = async (view, name) => {
  if (shots) await view.page.screenshot({ path: path.join(shots, `${engine}-${name}.png`) });
};

/** Scrolls the list and the messages away from where they open. */
const scrollBoth = async (view) => {
  await view.settled('Trail note');
  await view.page.evaluate(() => {
    window.layoutParts.list.scrollTop = 260;
    window.layoutParts.messages.scrollTop -= 300;
  });
  // The messages may load more, and the list draws the rows it came to.
  let last = JSON.stringify(await parts(view));
  await eventually(
    async () => {
      await view.page.waitForTimeout(150);
      const now = JSON.stringify(await parts(view));
      const still = now === last;
      last = now;
      return still;
    },
    true,
    'nothing moves any more'
  );
};

/** The ways out of the settings, from the page they opened with. */
const WAYS = {
  Escape: (view) => view.page.keyboard.press('Escape'),
  Back: (view) => view.page.goBack(),
  'the gear': (view) => view.button('Settings').click(),
};

await mainViewSuite((check) => {
  [1280, 1000, 751].forEach((width) =>
    check(`beside the rail, ${width} px`, { at, ...sized(width) }, async (view) => {
      const { page } = view;
      const settings = page.getByTestId('settings');
      await fill(view);
      await view.composer.click();
      await page.keyboard.type(DRAFT);
      await remember(view);
      await scrollBoth(view);
      const before = await parts(view);
      const address = await addressOf(view);
      assert.equal(before.list.scrolled, 260);
      await picture(view, `${width}-page`);

      for (const [name, leave] of Object.entries(WAYS)) {
        await view.button('Settings').click();
        await settings.getByRole('heading', { level: 1, name: 'Account' }).waitFor();
        await picture(view, `${width}-settings`);

        // They take the whole window but for the rail, and nothing shows through.
        const [, , railEnd] = await boxOf(page.getByTestId('client-rail'));
        assert.deepEqual(await boxOf(settings), [railEnd, 0, width, 800], `${name}: their place`);
        const seen = await onTop(view);
        assert.ok(seen.settings > 0 && seen.rail > 0, `${name}: ${JSON.stringify(seen)}`);
        assert.deepEqual([seen.list, seen.other], [0, 0], `${name}: only the rail beside them`);
        assert.equal(await view.row('Harbor Plans').isVisible(), false, 'the list is hidden');
        assert.equal(await view.composer.isVisible(), false, 'and the message box');
        assert.deepEqual(await parts(view), before, `${name}: all stays as it is under them`);

        await leave(view);
        await settings.waitFor({ state: 'detached' });
        assert.equal(await addressOf(view), address, `${name}: back at the room`);
        assert.deepEqual(await parts(view), before, `${name}: all is where it was`);
        await eventually(() => view.composer.innerText(), DRAFT, name);
        assert.equal((await onTop(view)).settings, 0);
      }
    })
  );

  const narrow = { 'a window of 750 px': sized(750), 'a phone': PHONE };
  Object.entries(narrow).forEach(([name, options]) =>
    check(`over everything in ${name}`, { at: '/home/', ...options }, async (view) => {
      const { page } = view;
      const { width, height } = page.viewportSize();
      const settings = page.getByTestId('settings');
      const whole = async (what) => {
        assert.deepEqual(await boxOf(settings), [0, 0, width, height], `${what}: their place`);
        const { rail, list, other } = await onTop(view);
        assert.deepEqual([rail, list, other], [0, 0, 0], `${what}: nothing else in sight`);
      };

      // From the list, by the gear.
      await fill(view);
      await remember(view);
      await page.evaluate(() => {
        window.layoutParts.list.scrollTop = 260;
      });
      await page.waitForTimeout(300);
      const listed = await parts(view);
      const home = await addressOf(view);
      await view.button('Settings').click();
      await settings.getByRole('navigation', { name: 'Settings' }).waitFor();
      await page.waitForTimeout(400);
      await picture(view, `${name.split(' ').pop()}-menu`);
      await whole('from the list');
      await settings.getByText('Notifications', { exact: true }).click();
      await settings.getByRole('heading', { level: 1, name: 'Notifications' }).waitFor();
      await page.waitForTimeout(400);
      await picture(view, `${name.split(' ').pop()}-page`);
      await page.goBack();
      await page.waitForTimeout(400);
      assert.equal(await settings.count(), 1, 'Back goes to their menu first');
      await page.goBack();
      await settings.waitFor({ state: 'detached' });
      assert.equal(await addressOf(view), home);
      assert.deepEqual(await parts(view), listed, 'the list is as it was');
      await view.sees(view.row('Workshop 05'), 'the list is in front');

      // From a room, by the menu above it.
      await page.evaluate((hash) => {
        window.location.hash = hash;
      }, at);
      await view.sees(view.title);
      await view.settled('Trail note');
      await remember(view);
      await scrollBoth(view);
      const reading = await parts(view);
      const room = await addressOf(view);
      for (const way of ['Back', 'Escape']) {
        await view.button('More options').first().click();
        await page.waitForTimeout(400);
        await page.getByRole('button', { name: 'Room Settings', exact: true }).click();
        await settings.waitFor();
        await page.waitForTimeout(400);
        await whole(`from the room, ${way}`);
        await WAYS[way](view);
        await settings.waitFor({ state: 'detached' });
        assert.equal(await addressOf(view), room, way);
        assert.deepEqual(await parts(view), reading, `${way}: the messages are as they were`);
        await view.sees(view.title, `${way}: the room is in front`);
      }
    })
  );

  // Phones on their side: in layers, and wide enough for the columns.
  [667, 844].forEach((width) =>
    check(
      `all of the menu in a low window, ${width} px`,
      { at: '/home/', ...sized(width, 375) },
      async (view) => {
        const { page } = view;
        const settings = page.getByTestId('settings');
        await view.row('Harbor Plans').waitFor({ state: 'attached' });
        await view.button('Settings').click();
        const menu = settings.getByRole('navigation', { name: 'Settings' });
        await menu.waitFor();
        await page.waitForTimeout(400);
        const last = menu.getByRole('button').last();
        // Whether a finger or the pointer meets the last entry where it stands.
        const met = () =>
          last.evaluate((entry) => {
            const { x, y, width: across, height } = entry.getBoundingClientRect();
            return entry.contains(document.elementFromPoint(x + across / 2, y + height / 2));
          });
        assert.equal(await met(), false, 'the menu is higher than the window');
        await menu.hover({ position: { x: 60, y: 100 } });
        await page.mouse.wheel(0, 2_000);
        await eventually(met, true, 'its last entry is in reach');
        await picture(view, `${width}-low-menu`);
      }
    )
  );

  check('kept open while the window changes its width', { at, ...sized(1280) }, async (view) => {
    const { page } = view;
    const settings = page.getByTestId('settings');
    await fill(view);
    await view.composer.click();
    await page.keyboard.type(DRAFT);
    await remember(view);
    await scrollBoth(view);
    const before = await parts(view);
    await view.button('Settings').click();
    await settings.getByRole('heading', { level: 1, name: 'Account' }).waitFor();
    for (const width of [751, 750, 390, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.waitForTimeout(400);
      const { rail, list, other } = await onTop(view);
      assert.deepEqual([list, other], [0, 0], `${width}: nothing shows through`);
      assert.equal(rail > 0, width > 750, `${width}: the rail beside them, or under them`);
      await settings.getByRole('heading', { level: 1, name: 'Account' }).waitFor();
    }
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });
    const after = await parts(view);
    Object.keys(before).forEach((name) =>
      assert.deepEqual(after[name].place, before[name].place, `${name}: the same, where it was`)
    );
    assert.equal(after.list.scrolled, before.list.scrolled, 'the list');
    await eventually(() => view.composer.innerText(), DRAFT);
  });
});
