// Jump to Time: the day, month, year, hour and minute one picks for it, how far
// they go (from the room's start to now), what is asked for with them, and the
// keys. On the page of `main-view-timeline`; no homeserver.
//
// MAIN_VIEW_SHOTS is a directory to leave pictures of every state in.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite, NOW } from './support/mainView.mjs';

const HARBOR = '!harbor:example.org';
const at = `/home/${HARBOR}`;
const PIER = 'See you at the pier';
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
/** 28 May 2031, 15:45. */
const LATE = Date.UTC(2031, 4, 28, 15, 45);
const rows = { showHidden: false, hideMembership: false, hideProfile: true };

/** The room began on 20 November 2029 at 09:41. */
const CREATED = Date.UTC(2029, 10, 20, 9, 41, 30);
const since = (ts) => [['setCreated', HARBOR, ts]];
const old = { at, world: since(CREATED), settings: { hour24Clock: true } };

const shots = process.env.MAIN_VIEW_SHOTS;
const shot = async (view, name) => {
  if (shots) await view.page.screenshot({ path: `${shots}/${name}.png`, animations: 'disabled' });
};

// On a phone what is laid over the page stands beside the place it has in a window.
const choose = (view, name) => view.page.getByRole('button', { name, exact: true }).click();
const open = async (view) => {
  await view.message(PIER).waitFor();
  await view.button('More options').first().click();
  await choose(view, 'Jump to Time');
  await view.page.getByText('Open Timeline').waitFor();
};
/** Also while a sheet of its own lies over it. */
const opener = (view, what) =>
  view.page.getByRole('button', { name: new RegExp(`^${what} `), includeHidden: true });
/** What the dialog says it goes to. */
const says = (view, time, date) =>
  eventually(
    async () => [await opener(view, 'Time').innerText(), await opener(view, 'Date').innerText()],
    [time, date]
  );
const column = (view, name) => view.page.getByRole('group', { name, exact: true });
const choice = (view, name, value) =>
  column(view, name).getByRole('button', { name: String(value), exact: true });
const pick = (view, name, value) => choice(view, name, value).click();
/** Of a column: what is offered, what of it can be pressed, and what is chosen. */
const offered = (view, name) =>
  column(view, name)
    .getByRole('button')
    .evaluateAll((all) => ({
      all: all.map((one) => one.innerText),
      open: all.filter((one) => !one.disabled).map((one) => one.innerText),
      chosen: all
        .filter((one) => one.getAttribute('aria-pressed') === 'true')
        .map((one) => one.innerText),
    }));
const upTo = (from, to) =>
  Array.from({ length: to - from + 1 }, (_, index) => String(from + index));
const padded = (from, to) => upTo(from, to).map((one) => one.padStart(2, '0'));
const closePicker = async (view, name) => {
  await view.page.keyboard.press('Escape');
  await column(view, name).waitFor({ state: 'detached' });
};
/** What the timeline is asked for. */
const goes = async (view, ts) => {
  await view.world('refuse', 'room.eventAt', 'Nothing was found');
  await choose(view, 'Open Timeline');
  await eventually(async () => (await view.asked('room.eventAt')).at(-1), {
    roomId: HARBOR,
    ts,
    rows,
  });
};

await mainViewSuite((check) => {
  check('it opens at this minute, and goes to its start', old, async (view) => {
    await open(view);
    await says(view, '15:00', '14 May 2031');
    await shot(view, 'jump');
    await goes(view, NOW);
    await view.page.getByText('Nothing was found').waitFor();
    await shot(view, 'jump-refused');
  });

  check('a day, a month and a year are picked, and the time stays', old, async (view) => {
    await open(view);
    await opener(view, 'Date').click();
    assert.deepEqual(await offered(view, 'Day'), {
      all: upTo(1, 31),
      open: upTo(1, 14),
      chosen: ['14'],
    });
    const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
    assert.deepEqual(await offered(view, 'Month'), {
      all: months,
      open: months.slice(0, 5),
      chosen: ['May'],
    });
    assert.deepEqual(await offered(view, 'Year'), {
      all: ['2029', '2030', '2031'],
      open: ['2029', '2030', '2031'],
      chosen: ['2031'],
    });
    await shot(view, 'jump-date');

    await pick(view, 'Day', 3);
    await says(view, '15:00', '3 May 2031');
    await pick(view, 'Month', 'Jan');
    await says(view, '15:00', '3 Jan 2031');
    assert.deepEqual((await offered(view, 'Day')).open, upTo(1, 31), 'every day of a past month');
    await pick(view, 'Year', 2030);
    await says(view, '15:00', '3 Jan 2030');
    assert.deepEqual((await offered(view, 'Month')).open, months, 'every month of a past year');
    await closePicker(view, 'Day');
    await goes(view, Date.UTC(2030, 0, 3, 15));
  });

  check('a day that a month does not have becomes its last', old, async (view) => {
    await open(view);
    await opener(view, 'Date').click();
    await pick(view, 'Month', 'Mar');
    await pick(view, 'Day', 31);
    await pick(view, 'Month', 'Feb');
    await says(view, '15:00', '28 Feb 2031');
    assert.deepEqual((await offered(view, 'Day')).all, upTo(1, 28));
    await pick(view, 'Month', 'Mar');
    await says(view, '15:00', '28 Mar 2031');
  });

  check('nothing is picked before the room began', old, async (view) => {
    await open(view);
    await opener(view, 'Date').click();
    await pick(view, 'Year', 2029);
    // May 2029 was before it: the room's start stands in.
    await says(view, '09:41', '20 Nov 2029');
    assert.deepEqual((await offered(view, 'Month')).open, ['Nov', 'Dec']);
    assert.deepEqual((await offered(view, 'Day')).open, upTo(20, 30));
    await closePicker(view, 'Day');
    await opener(view, 'Time').click();
    assert.deepEqual(await offered(view, 'Hour'), {
      all: padded(0, 23),
      open: padded(9, 23),
      chosen: ['09'],
    });
    assert.deepEqual(await offered(view, 'Minutes'), {
      all: padded(0, 59),
      open: padded(41, 59),
      chosen: ['41'],
    });
    await shot(view, 'jump-time-24');
    await pick(view, 'Hour', '10');
    assert.deepEqual((await offered(view, 'Minutes')).open, padded(0, 59));
    await pick(view, 'Minutes', '05');
    await says(view, '10:05', '20 Nov 2029');
    await pick(view, 'Hour', '09');
    await says(view, '09:41', '20 Nov 2029');
    await closePicker(view, 'Hour');
    await goes(view, CREATED);
  });

  check('nothing is picked after now', old, async (view) => {
    await open(view);
    await opener(view, 'Time').click();
    assert.deepEqual((await offered(view, 'Hour')).open, padded(0, 15));
    assert.deepEqual((await offered(view, 'Minutes')).open.slice(0, 1), ['00']);
    assert.ok((await offered(view, 'Minutes')).open.length < 5, 'the minutes to come are closed');
    await pick(view, 'Hour', '08');
    await pick(view, 'Minutes', '45');
    await says(view, '08:45', '14 May 2031');
    // A later minute of this hour is still to come: it is now again.
    await pick(view, 'Hour', '15');
    await says(view, '15:00', '14 May 2031');
  });

  check(
    'a clock of twelve hours has a morning and an afternoon',
    { ...old, settings: {} },
    async (view) => {
      await open(view);
      await says(view, '03:00 PM', '14 May 2031');
      await opener(view, 'Time').click();
      assert.deepEqual(await offered(view, 'Hour'), {
        all: ['12', ...padded(1, 11)],
        open: ['12', '01', '02', '03'],
        chosen: ['03'],
      });
      assert.deepEqual(await offered(view, 'Period'), {
        all: ['AM', 'PM'],
        open: ['AM', 'PM'],
        chosen: ['PM'],
      });
      await shot(view, 'jump-time-12');
      await pick(view, 'Period', 'AM');
      await says(view, '03:00 AM', '14 May 2031');
      assert.deepEqual((await offered(view, 'Hour')).open, ['12', ...padded(1, 11)]);
      await pick(view, 'Hour', '12');
      await says(view, '12:00 AM', '14 May 2031');
      await pick(view, 'Period', 'PM');
      await says(view, '12:00 PM', '14 May 2031');
      // The room began in a morning, in which it has no earlier one.
      await closePicker(view, 'Hour');
      await choose(view, 'Beginning');
      await opener(view, 'Time').click();
      assert.deepEqual((await offered(view, 'Hour')).open, ['09', '10', '11']);
      assert.deepEqual((await offered(view, 'Period')).open, ['AM', 'PM']);
    }
  );

  check('the presets say which of them is chosen', old, async (view) => {
    await open(view);
    const chosen = () =>
      view.page
        .getByRole('button', { name: /^(Today|Yesterday|Beginning)$/ })
        .evaluateAll((all) =>
          all.map((one) => `${one.innerText} ${one.getAttribute('aria-pressed')}`)
        );
    assert.deepEqual(await chosen(), ['Today false', 'Yesterday false', 'Beginning false']);
    await choose(view, 'Today');
    await says(view, '00:00', '14 May 2031');
    assert.deepEqual(await chosen(), ['Today true', 'Yesterday false', 'Beginning false']);
    await choose(view, 'Beginning');
    await says(view, '09:41', '20 Nov 2029');
    assert.deepEqual(await chosen(), ['Today false', 'Yesterday false', 'Beginning true']);
    await shot(view, 'jump-beginning');
  });

  const morning = { ...old, world: since(NOW - 60 * MINUTE) };
  check('a room of today offers only its beginning', morning, async (view) => {
    await open(view);
    await choose(view, 'Beginning');
    const presets = view.page.getByRole('button', { name: /^(Today|Yesterday)$/ });
    await presets.first().waitFor({ state: 'detached' });
    await says(view, '14:00', '14 May 2031');
    await opener(view, 'Date').click();
    assert.deepEqual((await offered(view, 'Day')).open, ['14']);
    assert.deepEqual((await offered(view, 'Month')).open, ['May']);
    assert.deepEqual((await offered(view, 'Year')).open, ['2031']);
  });

  // Whoever makes a room writes when it began, on a homeserver of their own.
  for (const [what, ts] of [
    ['long after now', NOW + 9 * 365 * DAY],
    ['at a time no calendar has', 9e15],
    ['before all clocks', -9e15],
  ]) {
    check(
      `a room said to begin ${what} is opened all the same`,
      { ...old, world: since(ts) },
      async (view) => {
        await open(view);
        await choose(view, 'Beginning');
        assert.doesNotMatch(await opener(view, 'Date').innerText(), /Invalid/);
        await opener(view, 'Date').click();
        const years = (await offered(view, 'Year')).open;
        assert.ok(years.length <= 62 && years.at(-1) === '2031', `the years ${years}`);
      }
    );
  }

  const pacific = {
    ...old,
    now: Date.UTC(2031, 2, 20, 22, 0, 0),
    settings: { hour24Clock: true, timeZone: 'America/Los_Angeles' },
  };
  check('the clock stays over the change to summer time', pacific, async (view) => {
    await open(view);
    await says(view, '15:00', '20 Mar 2031');
    await opener(view, 'Date').click();
    await pick(view, 'Day', 5);
    await says(view, '15:00', '5 Mar 2031');
    // The clocks went from two to three on the 9th.
    await pick(view, 'Day', 9);
    await says(view, '15:00', '9 Mar 2031');
    await closePicker(view, 'Day');
    await opener(view, 'Time').click();
    await pick(view, 'Hour', '01');
    await says(view, '01:00', '9 Mar 2031');
    await pick(view, 'Hour', '15');
    await says(view, '15:00', '9 Mar 2031');
  });

  const twice = { ...pacific, now: Date.UTC(2031, 10, 2, 9, 30, 0) };
  check('a minute stays in its hour where the clock shows that twice', twice, async (view) => {
    await open(view);
    await says(view, '01:30', '2 Nov 2031');
    await opener(view, 'Time').click();
    await pick(view, 'Minutes', '10');
    await says(view, '01:10', '2 Nov 2031');
    await closePicker(view, 'Hour');
    await goes(view, Date.UTC(2031, 10, 2, 9, 10));
  });

  check('it is worked with the keyboard', old, async (view) => {
    const { page } = view;
    const focused = () => page.evaluate(() => document.activeElement?.textContent ?? '');
    await open(view);
    await opener(view, 'Date').focus();
    await page.keyboard.press('Enter');
    await column(view, 'Day').waitFor();
    assert.equal(await opener(view, 'Date').getAttribute('aria-pressed'), 'true');
    await page.keyboard.press('ArrowDown');
    await eventually(focused, '1');
    await page.keyboard.press('ArrowDown');
    await eventually(focused, '2');
    await page.keyboard.press('Enter');
    await says(view, '15:00', '2 May 2031');
    assert.equal(await focused(), '2', 'the focus stays at what was picked');
    await page.keyboard.press('ArrowUp');
    await eventually(focused, '1');
    // Escape closes the picker alone, then the dialog.
    await closePicker(view, 'Day');
    await eventually(
      () => opener(view, 'Date').evaluate((one) => one === document.activeElement),
      true,
      'the focus is back at the date'
    );
    await page.getByText('Open Timeline').waitFor();
    await page.keyboard.press('Escape');
    await page.getByText('Open Timeline').waitFor({ state: 'detached' });
  });

  check('a picker opens with what is chosen in sight', { ...old, now: LATE }, async (view) => {
    const inSight = (name, value) =>
      choice(view, name, value).evaluate((one) => {
        const box = one.parentElement.parentElement.getBoundingClientRect();
        const { top, bottom } = one.getBoundingClientRect();
        return top >= box.top && bottom <= box.bottom;
      });
    await open(view);
    await opener(view, 'Time').click();
    assert.deepEqual([await inSight('Hour', 15), await inSight('Minutes', 45)], [true, true]);
    assert.equal(await inSight('Hour', '00'), false, 'the others are where they were');
    await closePicker(view, 'Hour');
    await opener(view, 'Date').click();
    assert.equal(await inSight('Day', 28), true);
  });

  check('Left and Right go to the column beside', old, async (view) => {
    const { page } = view;
    const focused = () => page.evaluate(() => document.activeElement?.textContent ?? '');
    await open(view);
    await opener(view, 'Date').focus();
    await page.keyboard.press('Enter');
    await column(view, 'Day').waitFor();
    await page.keyboard.press('ArrowRight');
    await eventually(focused, '1', 'into the first column');
    for (const [key, there] of [
      ['ArrowRight', 'May'],
      ['ArrowRight', '2031'],
      ['ArrowRight', '14'],
      ['ArrowLeft', '2031'],
      ['ArrowLeft', 'May'],
      ['ArrowUp', 'Apr'],
    ]) {
      await page.keyboard.press(key);
      await eventually(focused, there, key);
    }
  });

  check('a failure goes when another time is chosen', old, async (view) => {
    await open(view);
    await goes(view, NOW);
    const words = view.page.getByText('Nothing was found');
    await words.waitFor();
    await choose(view, 'Yesterday');
    await words.waitFor({ state: 'detached' });
  });

  check('a second press asks nothing again', old, async (view) => {
    await open(view);
    await choose(view, 'Yesterday');
    await view.world('hold', 'room.eventAt');
    const go = view.page.getByRole('button', { name: 'Open Timeline' });
    await go.click();
    await eventually(() => go.getAttribute('aria-disabled'), 'true');
    await shot(view, 'jump-loading');
    await go.click({ force: true });
    await view.page.waitForTimeout(100);
    assert.equal((await view.asked('room.eventAt')).length, 1);
    await view.world('release', 'room.eventAt');
    await go.waitFor({ state: 'detached' });
  });

  check(
    'on a phone the pickers are sheets, which Back closes alone',
    { ...old, phone: true },
    async (view) => {
      await open(view);
      await shot(view, 'jump-phone');
      await opener(view, 'Date').click();
      await column(view, 'Day').waitFor();
      await shot(view, 'jump-phone-date');
      await pick(view, 'Day', 2);
      await says(view, '15:00', '2 May 2031');
      await view.page.goBack();
      await column(view, 'Day').waitFor({ state: 'detached' });
      await view.page.getByText('Open Timeline').waitFor();
      await opener(view, 'Time').click();
      await column(view, 'Hour').waitFor();
      await shot(view, 'jump-phone-time');
    }
  );

  if (shots) {
    const dark = { ...old, screen: { colorScheme: 'dark' } };
    check('pictures in the dark', dark, async (view) => {
      await open(view);
      await shot(view, 'jump-dark');
      await opener(view, 'Date').click();
      await shot(view, 'jump-date-dark');
    });
  }
});
