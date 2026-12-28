// Larger text in the whole app on the mock backend, as Dirac's own setting
// makes it: which columns stand side by side goes by the room there is at that
// size. Twice as large, a window looks as one half as wide and half as high
// does, so that the messages always have the width to be read.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const at = '/home/!harbor:example.org';
const PIER = 'See you at the pier';
const TIDES = 'High tide is at noon';
const SIZES = [125, 150, 200];
/** Widths that every size leaves in whole pixels, among them a phone's widest (750). */
const WIDTHS = [2400, 1800, 1500, 1200, 900];
const HEIGHT = 1200;

/**
 * What stands side by side, each with its width, and the buttons of the room's
 * header and of the message box, in pixels of the layout: `scale` of the screen's.
 */
const layout = (page, scale) =>
  page.evaluate((by) => {
    const places = {
      list: '[data-room-list]',
      timeline: '[data-testid="timeline"]',
      composer: '[data-room-composer]',
      members: '[data-testid="members-drawer"]',
      search: '[data-testid="search-column"]',
      bar: '[data-testid="room-header-search"]',
    };
    /** Whether it is there to see, and not under something else. */
    const seen = (element) => {
      const { left, top, width, height } = element.getBoundingClientRect();
      if (!width || !height) return false;
      const there = document.elementFromPoint(left + width / 2, top + height / 2);
      return !!there && (element.contains(there) || there.contains(element));
    };
    const columns = Object.fromEntries(
      Object.entries(places).flatMap(([name, selector]) => {
        const element = [...document.querySelectorAll(selector)].find(seen);
        return element ? [[name, Math.round(element.getBoundingClientRect().width / by)]] : [];
      })
    );
    const header = document.querySelector('[data-testid="room-title"]')?.closest('header');
    const buttons = [header, document.querySelector('[data-room-composer]')].map((area) =>
      [...(area?.querySelectorAll('button') ?? [])]
        .filter(seen)
        .map((one) => one.getAttribute('aria-label') ?? one.textContent)
    );
    return { columns, buttons, narrow: document.documentElement.classList.contains('narrow-page') };
  }, scale);

/** The same, but for a pixel or two that rounding and lines take. */
const assertAlike = (now, usual, what) => {
  const { columns, ...rest } = now;
  const { columns: usualColumns, ...usualRest } = usual;
  assert.deepEqual(rest, usualRest, what);
  assert.deepEqual(Object.keys(columns), Object.keys(usualColumns), `${what}: the columns`);
  Object.entries(columns).forEach(([name, width]) => {
    const wanted = usualColumns[name];
    assert.ok(Math.abs(width - wanted) <= 16, `${what}: ${name} is ${width} wide, not ${wanted}`);
  });
};

const settled = async (page) => page.waitForTimeout(400);

/** Another text size, chosen in the settings, which are closed again. */
const choose = async (view, wanted) => {
  const { page } = view;
  await view.button('Settings').click();
  const settings = page.getByTestId('settings');
  await settings.getByRole('button', { name: 'Appearance' }).click();
  const row = settings.locator('[data-setting="zoom"]');
  await row.waitFor();
  for (let step = 0; step < 20; step += 1) {
    const now = Number(/(\d+)%/.exec(await row.innerText())?.[1]);
    if (now === wanted) break;
    await row.getByRole('button', { name: now < wanted ? /more/ : /less/ }).click();
  }
  await row.getByText(`${wanted}%`).waitFor();
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'detached' });
  await settled(page);
};

await mainViewSuite((check) => {
  const places = { 'a room': at, 'a search beside the room': `${at}?search=1` };
  Object.entries(places).forEach(([what, where]) =>
    SIZES.forEach((size) =>
      check(`${what} at ${size} %`, { at: where, settings: { pageZoom: size } }, async (view) => {
        const { page } = view;
        // The same app at the usual size, in a window as much smaller. What a
        // page stores of its settings another of the same browser takes over.
        const apart = await view.context
          .browser()
          .newContext({ locale: 'en-US', timezoneId: 'UTC' });
        await apart.addInitScript(() =>
          Object.assign(window, { worldStart: {}, worldAtStart: [] })
        );
        const usual = await apart.newPage();
        const scale = size / 100;
        /** What stands there first has come, the search with its code. */
        const ready = async (one, width, height) => {
          await one.setViewportSize({ width, height });
          await one.getByTestId('timeline').getByText(PIER, { exact: true }).waitFor();
          if (where !== at) await one.getByTestId('search-column').waitFor();
        };
        await ready(page, WIDTHS[0], HEIGHT);
        await usual.goto(page.url());
        await ready(usual, WIDTHS[0] / scale, HEIGHT / scale);
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: HEIGHT });
          await usual.setViewportSize({ width: width / scale, height: HEIGHT / scale });
          await settled(page);
          // A slow machine draws them later than that.
          for (let tries = 0; ; tries += 1) {
            const larger = await layout(page, scale);
            try {
              assertAlike(larger, await layout(usual, 1), `${width} px`);
              const { timeline = 370 } = larger.columns;
              assert.ok(timeline >= 370, `${width} px: ${timeline} for the messages`);
              break;
            } catch (error) {
              if (tries === 20) throw error;
              await page.waitForTimeout(250);
            }
          }
        }
        await apart.close();
      })
    )
  );

  check(
    'a larger text chosen while a room is open, and the usual one again',
    // Just wide enough for three columns, and at 150 % just as wide as a phone.
    { at, screen: { viewport: { width: 1125, height: 900 } } },
    async (view) => {
      const { page } = view;
      await view.message(PIER).waitFor();
      await view.composer.click();
      await page.keyboard.type('Half a word');
      const before = await layout(page, 1);
      assert.ok(before.columns.members && before.columns.list, 'three columns');
      await choose(view, 120);
      const some = await layout(page, 1.2);
      assert.deepEqual([!!some.columns.members, !!some.columns.list], [false, true], '120 %');
      await choose(view, 150);
      const phone = await layout(page, 1.5);
      assert.deepEqual(Object.keys(phone.columns), ['timeline', 'composer'], '150 %');
      assert.ok(phone.narrow);
      assert.equal(await view.composer.innerText(), 'Half a word');
      // The way to the list, as on a phone, and from there to the settings.
      await view.button('Back').first().click();
      await view.row('Attic').waitFor();
      await choose(view, 100);
      await view.row('Harbor Plans').click();
      await settled(page);
      assert.equal(await view.composer.innerText(), 'Half a word');
      assertAlike(await layout(page, 1), before, 'the usual size again');
    }
  );

  check(
    'at 200 % a sheet has its step for Back, and no bar comes over a message',
    { at, settings: { pageZoom: 200 }, screen: { viewport: { width: 1280, height: 900 } } },
    async (view) => {
      const { page } = view;
      const message = view.message(TIDES).last();
      await message.waitFor();
      const bars = view.timeline.getByRole('button', { name: 'Message options' });
      await message.hover();
      await page.waitForTimeout(300);
      assert.equal(await bars.count(), 0);
      await message.click({ button: 'right' });
      const report = view.button('Report').last();
      await report.waitFor();
      await page.waitForTimeout(600);
      await report.click();
      const reason = page.getByRole('textbox', { name: 'Reason' });
      await reason.waitFor();
      await page.goBack();
      await reason.waitFor({ state: 'detached' });
      await eventually(() => page.url().includes('harbor'), true);
      await message.waitFor();
    }
  );
});
