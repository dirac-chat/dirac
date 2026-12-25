// How the emoji and sticker board looks: its measures, type and theme colors
// in the light and the dark theme, at rest, under the pointer, focused and
// chosen, and its size on a computer, a tablet and a phone.

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { eventually } from './support/mainView.mjs';
import { assertStyles, box, paintedOn, styles } from './support/seen.mjs';

const browser = await openHarnessBrowser(process.env.EMOJI_BOARD_TEST_BROWSER ?? 'msedge');
const base = process.env.EMOJI_BOARD_TEST_URL ?? 'http://127.0.0.1:8099';
const THEMES = ['light', 'dark'];
const NONE = 'rgba(0, 0, 0, 0)';
const errors = [];

/** @typedef {import('playwright-core').Page} Page */

const open = async (
  props = {},
  /** @type {{ theme?: string, width?: number, height?: number, query?: string }} */ setup = {}
) => {
  const { theme = 'light', width = 1280, height = 800, query = '' } = setup;
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/emoji-board.html?theme=${theme}${query}`);
  await page.waitForFunction(() => window.emojiBoard);
  await page.evaluate((given) => window.emojiBoard.show(given), { stays: true, ...props });
  await page.getByRole('textbox').waitFor();
  return page;
};
const theme = (/** @type {Page} */ page, name, /** @type {any} */ property) =>
  page.evaluate(([role, prop]) => window.emojiBoard.themeValue(role, prop), [name, property]);
const button = (/** @type {Page} */ page, name) => page.getByRole('button', { name, exact: true });
/** The board itself, by its size and its frame. */
const board = (/** @type {Page} */ page) => page.locator('[data-testid="host"] > *').first();

const focusRing = async (page, what, locator) => {
  await page.keyboard.press('Shift');
  await locator.focus();
  await assertStyles(`${what}, focused`, locator, {
    outlineStyle: 'solid',
    outlineWidth: '3px',
    outlineColor: await theme(page, 'Other.FocusRing'),
  });
  await locator.evaluate((one) => one.blur());
};

/** The frame, the tabs, the search box and the line at the bottom. */
const frame = async () => {
  for (const name of THEMES) {
    const page = await open({ tabs: true }, { theme: name });
    const on = await theme(page, 'Surface.OnContainer');
    const raised = await theme(page, 'SurfaceVariant.Container');
    await assertStyles(`the board in ${name}`, board(page), {
      width: '432px',
      height: '450px',
      backgroundColor: await theme(page, 'Surface.Container'),
      color: on,
      borderTopWidth: '1px',
      borderTopStyle: 'solid',
      borderTopColor: await theme(page, 'Surface.ContainerLine'),
      borderTopLeftRadius: '8px',
      overflow: 'hidden',
    });
    assert.match(
      (await styles(board(page), 'boxShadow')).boxShadow,
      /^rgba\(0, 0, 0, [\d.]+\) 0px 1px 12px -3px$/
    );
    const at = await box(board(page));

    // The tabs: the shown one filled.
    const tab = { height: '20px', paddingLeft: '8px', paddingRight: '8px', cursor: 'pointer' };
    await assertStyles(`the shown tab in ${name}`, button(page, 'Emoji'), {
      ...tab,
      borderTopLeftRadius: '4px',
      backgroundColor: await theme(page, 'Secondary.Main'),
      color: await theme(page, 'Secondary.OnMain'),
    });
    await assertStyles(`the other tab in ${name}`, button(page, 'Sticker'), {
      ...tab,
      backgroundColor: NONE,
      color: await theme(page, 'Secondary.Main'),
    });
    await assertStyles('the words of a tab', button(page, 'Sticker').locator('span'), {
      fontSize: '12px',
      lineHeight: '16px',
      fontWeight: '600',
    });
    const [sticker, emoji] = [await box(button(page, 'Sticker')), await box(button(page, 'Emoji'))];
    assert.deepEqual([sticker.left - at.left, sticker.top - at.top], [13, 13]);
    assert.equal(emoji.left - sticker.right, 4);
    await focusRing(page, 'a tab', button(page, 'Sticker'));

    // The search box, which has the focus from the start.
    const field = page.getByRole('textbox').locator('..');
    const search = await box(field);
    assert.deepEqual(
      [search.left - at.left, search.top - sticker.bottom, search.height, search.width],
      [13, 8, 40, 351]
    );
    await assertStyles(`the search box in ${name}`, field, {
      backgroundColor: raised,
      color: on,
      borderTopLeftRadius: '8px',
      paddingLeft: '12px',
      paddingRight: '12px',
      boxShadow: 'none',
    });
    await page.getByRole('textbox').focus();
    assert.equal(
      (await styles(field, 'boxShadow')).boxShadow,
      `${await theme(page, 'Other.FocusRing')} 0px 0px 0px 2px inset`
    );
    await assertStyles('what is typed', page.getByRole('textbox'), {
      fontSize: '14px',
      lineHeight: '20px',
      fontWeight: '400',
    });
    const glass = await box(field.locator('svg'));
    assert.deepEqual([glass.width, search.right - glass.right], [16, 12]);

    // The line at the bottom.
    const words = page.getByText(':slight_smile:', { exact: true });
    const line = words.locator('..');
    const seen = await box(line);
    assert.deepEqual(
      [seen.left - at.left, at.bottom - seen.bottom, seen.height, seen.width],
      [13, 13, 48, 351]
    );
    await assertStyles(`the line at the bottom in ${name}`, line, {
      backgroundColor: raised,
      color: on,
      borderTopLeftRadius: '8px',
      paddingLeft: '8px',
      columnGap: '12px',
    });
    await assertStyles('its words', words, {
      fontSize: '16px',
      lineHeight: '22px',
      fontWeight: '600',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    });
    const drawn = page.getByText('🙂', { exact: true }).last();
    await assertStyles('its emoji', drawn, { width: '32px', height: '32px', fontSize: '32px' });
    await page.close();
  }
  console.log('frame: size, border, tabs, search box and the line at the bottom');
};

/** A group's name and its emoji. */
const items = async () => {
  for (const name of THEMES) {
    const page = await open({}, { theme: name });
    const label = page.locator('label', { hasText: 'Your Own Pack' });
    await assertStyles(`a group's name in ${name}`, label, {
      position: 'sticky',
      top: '8px',
      paddingTop: '4px',
      paddingLeft: '8px',
      height: '24px',
      fontSize: '12px',
      lineHeight: '16px',
      fontWeight: '600',
      textTransform: 'uppercase',
      borderTopLeftRadius: '9999px',
      backgroundColor: await theme(page, 'SurfaceVariant.Container'),
      color: await theme(page, 'SurfaceVariant.OnContainer'),
    });
    const first = button(page, 'acorn emoji');
    const [over, item, next] = [
      await box(label),
      await box(first),
      await box(button(page, 'A striped horse emoji')),
    ];
    assert.equal(item.top - over.bottom, 8, 'under its name');
    assert.equal(next.left, item.right, 'side by side');
    // The names and the emoji are in the middle of what scrolls.
    // The name's width is that of its letters: not a whole number of pixels.
    const middle = (over.left + over.right) / 2;
    assert.ok(Math.abs(middle - item.right) < 0.1, `${middle} beside ${item.right}`);
    await assertStyles('its picture', first.getByRole('img'), {
      width: '32px',
      height: '32px',
      objectFit: 'contain',
    });

    const hover = await theme(page, 'Surface.ContainerHover');
    for (const [what, locator] of /** @type {[string, import('playwright-core').Locator][]} */ ([
      ['a custom emoji', first],
      ['an emoji', button(page, 'grinning face emoji')],
    ])) {
      await locator.scrollIntoViewIfNeeded();
      await assertStyles(`${what} in ${name}`, locator, {
        width: '48px',
        height: '48px',
        fontSize: '32px',
        lineHeight: '32px',
        borderTopLeftRadius: '8px',
        cursor: 'pointer',
        backgroundColor: NONE,
        outlineStyle: 'none',
      });
      await locator.hover();
      await assertStyles(`${what} pointed at in ${name}`, locator, { backgroundColor: hover });
      await page.mouse.move(1000, 780);
      await focusRing(page, what, locator);
    }

    await page.evaluate(() => window.emojiBoard.props({ tab: 'Sticker' }));
    const sticker = button(page, 'Waving emoji');
    await sticker.scrollIntoViewIfNeeded();
    await assertStyles(`a sticker in ${name}`, sticker, {
      width: '112px',
      height: '112px',
      borderTopLeftRadius: '8px',
      backgroundColor: NONE,
    });
    await assertStyles('its picture', sticker.getByRole('img'), {
      width: '96px',
      height: '96px',
      objectFit: 'contain',
    });
    await sticker.hover();
    await assertStyles('a sticker pointed at', sticker, { backgroundColor: hover });
    await page.close();
  }
  console.log('items: names of groups, emoji and stickers at rest, pointed at and focused');
};

/** The column at the side, its buttons and their names. */
const sidebar = async () => {
  for (const name of THEMES) {
    const page = await open({}, { theme: name });
    const at = await box(board(page));
    const recent = button(page, 'Recent');
    const seen = await box(recent);
    // 54 px for the column within the frame, 40 for a button in its middle.
    assert.deepEqual(
      [seen.width, seen.height, seen.top - at.top, at.right - seen.right],
      [40, 40, 9, 8]
    );
    await assertStyles(`the button of the group in sight in ${name}`, recent, {
      backgroundColor: await theme(page, 'Surface.ContainerActive'),
      color: await theme(page, 'Surface.OnContainer'),
      borderTopLeftRadius: '4px',
      cursor: 'pointer',
    });
    assert.deepEqual((await box(recent.locator('svg'))).width, 24);
    const tools = button(page, 'Tools');
    await assertStyles('another button', tools, {
      backgroundColor: await theme(page, 'Surface.Container'),
    });
    await assertStyles('the picture of a pack', tools.getByRole('img'), {
      width: '24px',
      height: '24px',
      objectFit: 'contain',
    });
    const [own, room] = [await box(button(page, 'Your Own Pack')), await box(tools)];
    assert.equal(room.top - own.bottom, 4, 'between two buttons');
    // A short line stands between the emoji used most and the packs.
    assert.equal(own.top - seen.bottom, 9);
    const hover = await theme(page, 'Surface.ContainerHover');
    for (const one of [recent, tools]) {
      await one.hover();
      await assertStyles(`a button pointed at in ${name}`, one, { backgroundColor: hover });
    }
    const tip = page.locator('#portalContainer').getByText('Tools', { exact: true });
    await tip.waitFor();
    await assertStyles('its name', tip, { fontSize: '14px', lineHeight: '20px' });
    assert.equal(await paintedOn(tip), await theme(page, 'Surface.Container'));
    await page.mouse.move(1000, 780);
    await focusRing(page, 'a button at the side', tools);
    // The emoji by kind stay at hand below however many packs.
    await page.evaluate(() =>
      window.emojiBoard.setOwnPack({ images: { one: { url: 'mxc://example.org/one' } } })
    );
    for (let index = 0; index < 12; index += 1) {
      await page.evaluate(
        (key) =>
          window.emojiBoard.setRoomPack('!club:example.org', `extra ${key}`, {
            pack: { display_name: `Extra ${key}` },
            images: { one: { url: 'mxc://example.org/one' } },
          }),
        index
      );
    }
    await button(page, 'Extra 11').waitFor({ state: 'attached' });
    const people = await box(button(page, 'Smileys & People'));
    assert.ok(people.bottom < at.bottom, 'the first kind of emoji stays in sight');
    await page.close();
  }
  console.log('sidebar: buttons at rest, chosen, pointed at and focused, their names and pictures');
};

/** The button that sends text as a reaction. */
const react = async () => {
  for (const name of THEMES) {
    const page = await open({ allowTextCustomEmoji: true }, { theme: name });
    await page.getByRole('textbox').fill('ship');
    const chip = button(page, 'React');
    await assertStyles(`the button in ${name}`, chip, {
      height: '24px',
      borderTopLeftRadius: '9999px',
      borderTopWidth: '1px',
      paddingLeft: '12px',
      paddingRight: '8px',
      backgroundColor: await theme(page, 'Primary.Container'),
      color: await theme(page, 'Secondary.OnContainer'),
      borderTopColor: await theme(page, 'Secondary.ContainerLine'),
      cursor: 'pointer',
    });
    await chip.hover();
    await assertStyles('the button pointed at', chip, {
      backgroundColor: await theme(page, 'Primary.ContainerHover'),
    });
    await page.close();
  }
  console.log('react: the button for a reaction of text');
};

/** What stands there without a pack. */
const none = async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/tests/emoji-board.html?packs=none`);
  await page.waitForFunction(() => window.emojiBoard);
  await page.evaluate(() => window.emojiBoard.show({ tab: 'Sticker' }));
  const words = page.getByText('No sticker packs', { exact: true });
  await words.waitFor();
  await assertStyles('the words', words, {
    fontSize: '15px',
    lineHeight: '22px',
    textAlign: 'center',
  });
  const where = page.getByText(
    'Add stickers to your own pack in Settings or to a pack in room or space settings.'
  );
  await assertStyles('where to add them', where, {
    fontSize: '12px',
    lineHeight: '18px',
    opacity: '0.75',
    textAlign: 'center',
  });
  const icon = await box(words.locator('xpath=../..').locator('svg'));
  assert.deepEqual([icon.width, icon.height], [36, 36]);
  assert.equal((await box(words)).top - icon.bottom, 12);
  await page.close();
  console.log('none: what a board without stickers says');
};

/** As wide as it may be on a narrow window, across a sheet, and in a panel. */
const sizes = async () => {
  for (const [width, expected] of [
    [390, 358],
    [820, 432],
    [1280, 432],
  ]) {
    const page = await open({}, { width });
    const { width: wide, height } = await box(board(page));
    assert.deepEqual([wide, height], [expected, 450], `in a window of ${width} px`);
    await page.close();
  }
  for (const width of [390, 820]) {
    const page = await open({ host: 'drawer' }, { width });
    const sheet = page.locator('[data-vaul-drawer]');
    const inSheet = page.getByRole('textbox').locator('xpath=ancestor::*[5]');
    await eventually(async () => (await box(sheet)).bottom, 800, 'the sheet is up');
    assert.deepEqual((await box(sheet)).width, width);
    await assertStyles(`in a sheet ${width} px wide`, inSheet, {
      width: `${width}px`,
      height: '450px',
      borderTopWidth: '0px',
      borderTopLeftRadius: '0px',
      boxShadow: 'none',
    });
    await page.close();
  }
  const page = await open({ host: 'panel', inline: true }, { width: 390 });
  const panel = await box(page.getByTestId('panel'));
  const inside = page.getByTestId('panel').locator('> *');
  assert.deepEqual(await box(inside), panel);
  await assertStyles('in the page', inside, {
    borderTopWidth: '0px',
    borderTopLeftRadius: '0px',
    boxShadow: 'none',
  });
  await page.close();
  console.log('sizes: by itself, in a sheet and in the page');
};

/** How many emoji stand side by side, and how high names, pictures and the column are. */
const places = async () => {
  /** How many of the smileys are in the first row. */
  const inRow = (/** @type {Page} */ page) =>
    button(page, 'grinning face emoji')
      .first()
      .evaluate((first) => {
        const { top } = first.getBoundingClientRect();
        const all = Array.from(first.parentElement.querySelectorAll('button'));
        return all.filter((one) => one.getBoundingClientRect().top === top).length;
      });
  for (const [width, props, expected] of /** @type {[number, object, number][]} */ ([
    [320, {}, 4],
    [390, {}, 5],
    [1280, {}, 7],
    [390, { host: 'drawer' }, 6],
    [800, { host: 'drawer' }, 14],
    [390, { host: 'panel', inline: true }, 5],
  ])) {
    const page = await open(props, { width, query: '&packs=none' });
    const what = `side by side in ${JSON.stringify(props)} ${width} px wide`;
    await eventually(() => inRow(page), expected, what);
    await page.close();
  }

  // A long name takes the lines it needs, and moves its emoji down.
  const page = await open();
  const name = `A pack ${'with a name that goes on and on '.repeat(3)}`.trim();
  await page.evaluate(
    (given) =>
      window.emojiBoard.setOwnPack({
        pack: { display_name: given },
        images: { acorn: { url: 'mxc://example.org/acorn' } },
      }),
    name
  );
  const label = page.locator('[data-group-id] label', { hasText: name });
  await label.waitFor();
  const [over, item] = [await box(label), await box(button(page, 'acorn emoji'))];
  assert.equal(over.height, 56, 'three lines');
  assert.equal(item.top - over.bottom, 8, 'under its name');
  const group = label.locator('..');
  const next = page.locator('[data-group-id]', { hasText: 'Tools' });
  assert.equal((await box(next)).top - (await box(group)).bottom, 8, 'above the next group');
  await page.close();

  // In a low column the kinds of emoji reach beyond its end by two thirds of its height.
  const low = await open({ host: 'panel', inline: true }, { width: 390 });
  await button(low, 'House').waitFor();
  for (let index = 0; index < 8; index += 1) {
    await low.evaluate(
      (key) =>
        window.emojiBoard.setRoomPack('!club:example.org', `extra ${key}`, {
          pack: { display_name: `Extra ${key}` },
          images: { one: { url: 'mxc://example.org/one' } },
        }),
      index
    );
  }
  await button(low, 'Extra 7').waitFor({ state: 'attached' });
  const flags = await box(button(low, 'Flags'));
  const panel = await box(low.getByTestId('panel'));
  assert.ok(Math.abs(flags.bottom - panel.bottom - 201) < 1, `${flags.bottom - panel.bottom}`);
  await low.close();

  // Without its picture an emoji is its name, as large as an emoji is.
  const bare = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await bare.route('**/pack-media/**', (route) => route.fulfill({ status: 404, body: '' }));
  await bare.goto(`${base}/tests/emoji-board.html`);
  await bare.waitForFunction(() => window.emojiBoard);
  await bare.evaluate(() => window.emojiBoard.show({ tab: 'Sticker', stays: true }));
  const sticker = button(bare, 'teapot emoji');
  await assertStyles('a sticker without its picture', sticker.getByText(':teapot:'), {
    fontSize: '25.6px',
  });
  // The line at the bottom offers to load it.
  await sticker.focus();
  await bare.getByRole('button', { name: 'Load teapot', exact: true }).waitFor();
  await bare.close();
  console.log('places: emoji side by side, long names, the low column and lost pictures');
};

try {
  await frame();
  await places();
  await items();
  await sidebar();
  await react();
  await none();
  await sizes();
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
