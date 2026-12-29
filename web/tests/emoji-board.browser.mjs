// The emoji and sticker board: what it offers and in which order, what a pick
// tells its host, its search, its tabs, its groups, the keyboard, and what
// changes in it while it is open. `EMOJI_BOARD_ONLY` runs only the checks
// whose name contains it.

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { eventually } from './support/mainView.mjs';

const browser = await openHarnessBrowser(process.env.EMOJI_BOARD_TEST_BROWSER ?? 'msedge');
const base = process.env.EMOJI_BOARD_TEST_URL ?? 'http://127.0.0.1:8099';
const only = process.env.EMOJI_BOARD_ONLY;
const PHONE =
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';
const TABLET =
  'Mozilla/5.0 (Linux; Android 15; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const WRITING_GROUPS = [
  'Smileys & People',
  'Animals & Nature',
  'Food & Drinks',
  'Activity',
  'Travel & Places',
  'Objects',
  'Symbols',
  'Flags',
];
const OWN = 'Your Own Pack';
/** In the page: what the line at the bottom of the board shows, the text in colons. */
const defineShownLine = () => {
  window.shownLine = () => {
    const walker = document.createTreeWalker(
      document.querySelector('[data-testid="host"]'),
      NodeFilter.SHOW_ELEMENT
    );
    let shown;
    while (walker.nextNode()) {
      const one = /** @type {Element} */ (walker.currentNode);
      // A picture that is still loading shows its name the same way.
      const words = one.childElementCount === 0 && !one.closest('button, [data-mxc]');
      if (words && /^:.+:$/.test(one.textContent)) shown = one.textContent;
    }
    return shown;
  };
};
const ACORN = ['onCustomEmojiSelect', 'mxc://example.org/acorn', 'acorn'];

/** An open board, and the ways a person looks at it. */
class Board {
  constructor(page, bare) {
    this.page = page;
    /** Whether there are no packs. */
    this.bare = bare;
    this.search = page.getByRole('textbox');
  }

  /** Opens the board with these props, and waits until it is there with its packs. */
  async show(props = {}) {
    await this.page.evaluate((given) => window.emojiBoard.show(given), props);
    await this.search.waitFor();
    if (props.tab !== 'Sticker') await this.group('Recent').waitFor();
    if (!this.bare) await this.button(OWN).waitFor();
  }

  async hide() {
    await this.page.evaluate(() => window.emojiBoard.hide());
    await this.search.waitFor({ state: 'detached' });
  }

  /** The name over a group of the board. */
  group(name) {
    return this.page.getByText(name, { exact: true });
  }

  /** An emoji or a sticker, by its name and not its shortcode. */
  item(name) {
    return this.page.getByRole('button', { name: `${name} emoji`, exact: true });
  }

  /** A button in the column at the side, or a tab. */
  button(name) {
    return this.page.getByRole('button', { name, exact: true });
  }

  /** The groups drawn now, from top to bottom: their names and their first shortcodes. */
  groups(items = 3) {
    return this.page
      .locator('[data-group-id]')
      .evaluateAll(
        (groups, count) =>
          groups.map((group) => [
            group.querySelector('label').textContent,
            ...Array.from(group.querySelectorAll('button'), (one) =>
              one.getAttribute('data-emoji-shortcode')
            ).slice(0, count),
          ]),
        items
      );
  }

  /** The shortcodes of what a search found; none while nothing is searched. */
  async found() {
    const [[name, ...shortcodes]] = await this.groups(1000);
    if (name === 'No results found') return [];
    return name === 'Search Results' ? shortcodes : undefined;
  }

  async finds(...expected) {
    await eventually(() => this.found(), expected, 'what the search found');
  }

  /** The names of the column's buttons, from top to bottom. */
  sidebar() {
    return this.page
      .locator('button[aria-pressed][aria-label]')
      .evaluateAll((buttons) => buttons.map((one) => one.getAttribute('aria-label')));
  }

  /** The column's button that is marked as where the board stands. */
  marked() {
    return this.page
      .locator('button[aria-pressed="true"][aria-label]')
      .evaluateAll((buttons) => buttons.map((one) => one.getAttribute('aria-label')));
  }

  /** What the line at the bottom shows: the text in colons. */
  preview() {
    return this.page.evaluate(() => window.shownLine());
  }

  /**
   * Types letters one after the other, with `delay` ms after each, however
   * slow the browser answers the suite; gives the first group's name then.
   */
  async types(text, delay) {
    await this.search.focus();
    return this.page.evaluate(async ([letters, ms]) => {
      for (const letter of letters) {
        document.execCommand('insertText', false, letter);
        await new Promise((resolve) => {
          setTimeout(resolve, ms);
        });
      }
      return document.querySelector('[data-group-id] label').textContent;
    }, /** @type {const} */ ([text, delay]));
  }

  /** What the board told its host since the last time this was asked. */
  told() {
    return this.page.evaluate(() => {
      const told = window.emojiBoard.told();
      window.emojiBoard.forget();
      return told;
    });
  }

  /** What has the focus: the search box, or a button by its name. */
  focus() {
    return this.page.evaluate(() => {
      const { activeElement } = document;
      if (activeElement === document.body) return 'nothing';
      if (activeElement.tagName === 'INPUT') return 'search';
      return activeElement.getAttribute('aria-label') ?? activeElement.innerText;
    });
  }

  /** How far a group's name stands from the upper edge of what scrolls. */
  offset(name) {
    return this.group(name).evaluate((label) => {
      const group = label.closest('[data-group-id]');
      let view = group.parentElement;
      while (!/auto|scroll/.test(getComputedStyle(view).overflowY)) view = view.parentElement;
      return Math.round(group.getBoundingClientRect().top - view.getBoundingClientRect().top);
    });
  }

  /** Longer than a search waits for more typing. */
  async quiet() {
    await this.page.waitForTimeout(300);
  }
}

const checks = [];
/** @typedef {{ query?: string, options?: import('playwright-core').BrowserContextOptions, open?: object | false }} Setup */
const check = (
  /** @type {string} */ name,
  /** @type {Setup} */ setup,
  /** @type {(board: Board, page: import('playwright-core').Page) => Promise<unknown>} */ run
) => checks.push({ name, setup, run });

check('groups stand in their order, each with its emoji', {}, async (board, page) => {
  await eventually(
    () => board.groups(),
    [
      ['Recent'],
      [OWN, 'acorn', 'zebra'],
      ['Tools', 'hammer'],
      ['Tea Club', 'teapot'],
      ['House', 'chimney'],
      ['Smileys & People', 'grinning', 'smiley', 'smile'],
    ]
  );
  assert.deepEqual(await board.sidebar(), [
    'Recent',
    OWN,
    'Tools',
    'Tea Club',
    'House',
    ...WRITING_GROUPS,
  ]);
  // Without a room, only the user's own packs and those enabled everywhere.
  await page.evaluate(() => window.emojiBoard.props({ roomId: undefined }));
  await eventually(() => board.sidebar(), ['Recent', OWN, 'Tools', ...WRITING_GROUPS]);
});

check('an emoji says what it is', {}, async (board) => {
  const read = (locator) =>
    locator.evaluate((one) =>
      [
        'type',
        'title',
        'aria-label',
        'data-emoji-type',
        'data-emoji-data',
        'data-emoji-shortcode',
      ].map((name) => one.getAttribute(name))
    );
  assert.deepEqual(await read(board.item('grinning face')), [
    'button',
    'grinning face',
    'grinning face emoji',
    'emoji',
    '😀',
    'grinning',
  ]);
  // A custom one by its description, else by its shortcode.
  assert.deepEqual(await read(board.item('A striped horse')), [
    'button',
    'A striped horse',
    'A striped horse emoji',
    'customEmoji',
    'mxc://example.org/zebra',
    'zebra',
  ]);
  assert.equal((await read(board.item('acorn')))[1], 'acorn');
  const picture = board.item('A striped horse').getByRole('img');
  assert.equal(await picture.getAttribute('alt'), 'A striped horse');
  assert.equal(await board.item('grinning face').innerText(), '😀');
});

check('stickers have a tab of their own', { open: { tab: 'Sticker' } }, async (board, page) => {
  // A pack that does not say what it is for is for both.
  await eventually(
    () => board.groups(),
    [
      [OWN, 'acorn', 'zebra'],
      ['Tea Club', 'teapot'],
      ['Stamps', 'bow', 'wave'],
      ['House', 'chimney'],
    ]
  );
  assert.deepEqual(await board.sidebar(), [OWN, 'Tea Club', 'Stamps', 'House']);
  assert.equal(await board.item('Waving').getAttribute('data-emoji-type'), 'sticker');
  assert.equal(await board.item('Waving').getAttribute('title'), 'Waving');
  // Nothing is shown at the bottom until a sticker is pointed at.
  assert.equal(await board.preview(), undefined);
  await board.item('Waving').hover();
  await eventually(() => board.preview(), ':wave:');
  await page.getByRole('img', { name: 'wave', exact: true }).waitFor();
});

check(
  'without packs the sticker tab says where to add them',
  { query: '?packs=none', open: false },
  async (board, page) => {
    await page.evaluate(() => window.emojiBoard.show({ tab: 'Sticker' }));
    await page.getByText('No sticker packs', { exact: true }).waitFor();
    await page
      .getByText(
        'Add stickers to your own pack in Settings or to a pack in room or space settings.',
        { exact: true }
      )
      .waitFor();
    assert.deepEqual(await board.sidebar(), []);
    // The emoji tab needs no such words: it has the emoji of the writing systems.
    await page.evaluate(() => window.emojiBoard.props({ tab: 'Emoji' }));
    await eventually(() => board.sidebar(), ['Recent', ...WRITING_GROUPS]);
    assert.equal(await page.getByText('No sticker packs').count(), 0);
  }
);

check('the emoji used most lead the board', { open: false }, async (board, page) => {
  const set = (reaction, message) =>
    page.evaluate(([r, m]) => window.emojiBoard.setRecent(r, m), [reaction, message]);
  const recent = async () => (await board.groups(100))[0];
  await set(['👍'], ['😂', 'party=mxc://example.org/party', 'nope', '❤']);
  await board.show();
  await eventually(recent, ['Recent', 'joy', 'party', 'heart']);
  // An open board keeps its order.
  await set(['👍'], ['🎉']);
  await board.quiet();
  assert.deepEqual(await recent(), ['Recent', 'joy', 'party', 'heart']);
  await board.item('party').click();
  assert.deepEqual((await board.told())[0], [
    'onCustomEmojiSelect',
    'mxc://example.org/party',
    'party',
  ]);
  await board.show({ suggestionContext: 'reaction' });
  await eventually(recent, ['Recent', 'thumbsup']);
});

check('no more than twenty emoji lead the board', { open: false }, async (board, page) => {
  const many = Array.from({ length: 25 }, (_, index) => String.fromCodePoint(0x1f600 + index));
  await page.evaluate((keys) => window.emojiBoard.setRecent([], keys), many);
  await board.show();
  await eventually(async () => (await board.groups(100))[0].length, 21);
  assert.deepEqual((await board.groups(2))[0], ['Recent', 'grinning', 'grin']);
});

check('emoji used most that come late are shown', { open: false }, async (board, page) => {
  await page.evaluate(() => {
    window.emojiBoard.holdRecent(true);
    window.emojiBoard.setRecent([], ['🎉']);
  });
  await board.show();
  assert.deepEqual((await board.groups())[0], ['Recent']);
  await page.evaluate(() => window.emojiBoard.holdRecent(false));
  await eventually(async () => (await board.groups())[0], ['Recent', 'tada']);
});

check('a pick is told to the host, and closes the board', {}, async (board, page) => {
  await board.item('acorn').click();
  await board.search.waitFor({ state: 'detached' });
  const [picked, closed] = await board.told();
  assert.deepEqual(picked, ACORN);
  assert.deepEqual(closed, ['requestClose']);

  // With Shift or Alt the board stays, for another one.
  await board.show({ stays: true });
  const grin = ['onEmojiSelect', '😀', 'grinning'];
  for (const [modifier, expected] of /** @type {['Shift' | 'Alt' | 'Control', string[][]][]} */ ([
    ['Shift', [grin]],
    ['Alt', [grin]],
    ['Control', [grin, ['requestClose']]],
  ])) {
    await board.item('grinning face').click({ modifiers: [modifier] });
    assert.deepEqual(await board.told(), expected, `with ${modifier}`);
  }
  // Beside the emoji nothing is picked.
  await board.group('House').click();
  assert.deepEqual(await board.told(), []);
  // A host that takes no emoji of a kind has the board closed all the same.
  await page.evaluate(() => window.emojiBoard.props({ onEmojiSelect: undefined }));
  await board.item('grinning face').click();
  assert.deepEqual(await board.told(), [['requestClose']]);
});

check(
  'a sticker is told whole, and its host may close the board itself',
  { open: { tab: 'Sticker', stays: true } },
  async (board, page) => {
    const wave = [
      'onStickerSelect',
      'mxc://example.org/wave',
      'wave',
      'Waving',
      { url: 'mxc://example.org/wave', body: 'Waving' },
    ];
    await board.item('Waving').click();
    assert.deepEqual(await board.told(), [wave, ['requestClose']]);
    await page.evaluate(() => window.emojiBoard.props({ ownsClosing: true }));
    await board.item('Waving').click();
    assert.deepEqual(await board.told(), [wave]);
  }
);

check('a search finds emoji by their names', {}, async (board) => {
  assert.equal(await board.search.getAttribute('placeholder'), 'Search');
  assert.equal(await board.search.getAttribute('maxlength'), '50');
  // Not at once: more typing may follow.
  assert.equal(await board.types('thumbs', 5), 'Recent');
  await board.finds('thumbsup', 'thumbsdown');
  // What was found stands above the groups, which stay.
  assert.deepEqual((await board.groups(0)).slice(0, 3), [['Search Results'], ['Recent'], [OWN]]);
  // By a custom emoji's description, whatever the case and the spaces.
  await board.search.fill('STRIPED h');
  await board.finds('zebra');
  // By a name it had before.
  await board.search.fill('person_walking_right');
  await board.finds('person_walking_facing_right');
  // By its label, not only its shortcode.
  await board.search.fill('slightly smiling');
  await board.finds('slight_smile');
  await board.search.fill('no such emoji');
  await board.finds();
  await board.group('No results found').waitFor();
  await board.search.fill('');
  await eventually(() => board.found(), undefined, 'no search any more');
  // A word that starts the name comes before one inside it; a hundred at most.
  await board.search.fill('e');
  await eventually(async () => (await board.found())?.length, 100);
  assert.deepEqual((await board.found()).slice(0, 4), [
    'e-mail',
    'regional_indicator_e',
    'ear',
    'eye',
  ]);
});

check('the best match is found among however many', { open: false }, async (board, page) => {
  await page.evaluate(() =>
    window.emojiBoard.setOwnPack({
      images: Object.fromEntries(
        Array.from({ length: 1500 }, (_, index) => [
          `cat_${index + 1000}`,
          { url: `mxc://example.org/cat_${index}` },
        ])
      ),
    })
  );
  await board.show();
  await board.search.fill('cat');
  await eventually(async () => (await board.found())?.length, 100);
  assert.equal((await board.found())[0], 'cat');
});

check('letters typed quickly are searched once', {}, async (board, page) => {
  await page.evaluate(() => window.emojiBoard.watchHead());
  await board.types('zebra', 40);
  await eventually(async () => (await board.found())?.length, 2);
  assert.deepEqual(await page.evaluate(() => window.emojiBoard.heads()), [
    'Recent 0',
    'Search Results 2',
  ]);
});

check('a new search starts at the top', {}, async (board, page) => {
  await board.search.fill('e');
  await eventually(async () => (await board.found())?.length, 100);
  await page.mouse.move(150, 300);
  await page.mouse.wheel(0, 300);
  await eventually(() => board.offset('Search Results'), -300);
  await board.search.fill('ea');
  await eventually(() => board.offset('Search Results'), 0);
});

check(
  'a reaction can be text',
  { open: { allowTextCustomEmoji: true, stays: true } },
  async (board) => {
    assert.equal(await board.search.getAttribute('placeholder'), 'Search or type a reaction ');
    const react = board.button('React');
    assert.equal(await react.count(), 0);
    await board.search.fill('  ship it ');
    await react.click();
    assert.deepEqual(await board.told(), [
      ['onCustomEmojiSelect', 'ship it', 'ship it'],
      ['requestClose'],
    ]);
    // Return does not send it, and there is nothing to send of spaces alone.
    await board.search.press('Enter');
    await board.search.fill('   ');
    await react.waitFor({ state: 'detached' });
    assert.deepEqual(await board.told(), []);
  }
);

check('text is no reaction where the host does not take it', {}, async (board) => {
  await board.search.fill('ship');
  await eventually(async () => (await board.found())?.length > 0, true);
  assert.equal(await board.button('React').count(), 0);
});

check('the tabs start each other anew', { open: { tabs: true } }, async (board, page) => {
  await board.search.fill('acorn');
  await board.finds('acorn');
  await board.button('Sticker').click();
  assert.deepEqual(await board.told(), [['onTabChange', 'Sticker']]);
  await eventually(() => board.sidebar(), [OWN, 'Tea Club', 'Stamps', 'House']);
  assert.equal(await board.search.inputValue(), '');
  assert.equal(await board.focus(), 'search');
  await eventually(() => board.found(), undefined);
  // From far down one tab to the top of the other.
  await page.mouse.move(150, 300);
  await page.mouse.wheel(0, 200);
  await eventually(async () => (await board.offset(OWN)) < 0, true);
  await board.button('Emoji').click();
  assert.deepEqual(await board.told(), [['onTabChange', 'Emoji']]);
  await eventually(() => board.offset('Recent'), 8);
  assert.equal(await board.preview(), ':slight_smile:');
});

check(
  'what is typed right before another tab is chosen is not searched there',
  { open: { tabs: true } },
  async (board, page) => {
    await board.search.fill('grinning');
    await page.evaluate(() => window.emojiBoard.props({ tab: 'Sticker' }));
    await eventually(() => board.sidebar(), [OWN, 'Tea Club', 'Stamps', 'House']);
    await page.evaluate(() => window.emojiBoard.watchHead());
    await board.quiet();
    assert.equal(await board.search.inputValue(), '');
    assert.deepEqual(await page.evaluate(() => window.emojiBoard.heads()), [`${OWN} 2`]);
    // What is typed on the new tab is, and what it found goes with the tab.
    await board.search.fill('no such sticker');
    await board.finds();
    await page.evaluate(() => {
      window.emojiBoard.watchHead();
      window.emojiBoard.props({ tab: 'Emoji' });
    });
    await eventually(async () => (await board.sidebar())[0], 'Recent');
    await board.quiet();
    assert.deepEqual(await page.evaluate(() => window.emojiBoard.heads()), [
      'No results found 0',
      'Recent 0',
    ]);
  }
);

check('the tabs say which one is chosen', { open: { tabs: true } }, async (board, page) => {
  const chosen = (pressed) =>
    page
      .getByRole('button', { name: /^(Sticker|Emoji)$/, pressed })
      .evaluateAll((tabs) => tabs.map((tab) => tab.textContent));
  assert.deepEqual([await chosen(true), await chosen(false)], [['Emoji'], ['Sticker']]);
  await board.button('Sticker').click();
  await eventually(() => chosen(true), ['Sticker']);
  assert.deepEqual(await chosen(false), ['Emoji']);
});

check('without a host for them there are no tabs', {}, async (board) => {
  assert.equal(await board.button('Sticker').count(), 0);
  assert.equal(await board.button('Emoji').count(), 0);
});

check(
  'a board in the page itself stays through picks and tabs',
  { open: { inline: true, host: 'panel', tabs: true, stays: true } },
  async (board, page) => {
    const box = page.getByTestId('panel');
    const [outer, inner] = await box.evaluate((panel) =>
      [panel, panel.firstElementChild].map((one) => {
        const { width, height } = one.getBoundingClientRect();
        return [width, height];
      })
    );
    assert.deepEqual(inner, outer, 'it fills its place');

    await board.search.fill('w');
    await eventually(async () => (await board.found())?.length, 100);
    await board.search.evaluate((one) => one.setAttribute('data-same', ''));
    // As a finger does it: the search box keeps the focus.
    await board.button('Sticker').evaluate((one) => one.click());
    await board.finds('wave', 'bow');
    assert.equal(await board.search.inputValue(), 'w');
    assert.equal(await board.search.getAttribute('data-same'), '', 'the same box');
    assert.equal(await board.focus(), 'search');
    await board.told();

    await board.item('Waving').first().click();
    assert.deepEqual(
      (await board.told()).map(([name]) => name),
      ['onStickerSelect', 'requestClose']
    );
    await board.button('Emoji').click();
    await board.search.fill('acorn');
    await board.finds('acorn');
    await board.told();
    await board.item('acorn').first().click();
    assert.deepEqual(await board.told(), [ACORN]);

    // Neither Escape nor a click beside it is the board's to answer.
    await page.keyboard.press('Escape');
    await page.locator('#before').click();
    assert.deepEqual(await board.told(), [['before']]);
    assert.equal(await board.focus(), 'Before');
    await board.hide();
    assert.deepEqual(await board.told(), []);
  }
);

check(
  'the keyboard goes through the board and not out of it',
  { open: { tabs: true } },
  async (board, page) => {
    const press = async (key, expected) => {
      await page.keyboard.press(key);
      assert.equal(await board.focus(), expected, key);
    };
    assert.equal(await board.focus(), 'search');
    // In the search box the arrows are the box's own.
    await press('ArrowDown', 'search');
    await page.keyboard.press('Tab');
    // Firefox stops at what scrolls as well, on the way in and out.
    const stops = !(await board.focus()).endsWith(' emoji');
    if (stops) {
      assert.equal(browser.browserType().name(), 'firefox');
      await page.keyboard.press('Tab');
    }
    assert.equal(await board.focus(), 'acorn emoji');
    assert.equal(await board.preview(), ':acorn:');
    await press('ArrowRight', 'A striped horse emoji');
    await press('ArrowDown', 'hammer emoji');
    await press('ArrowLeft', 'A striped horse emoji');
    await press('ArrowUp', 'acorn emoji');
    assert.equal(await board.preview(), ':acorn:');
    assert.equal(await board.offset('Recent'), 8, 'the arrows do not scroll');
    if (stops) await page.keyboard.press('Shift+Tab');
    await press('Shift+Tab', 'search');
    await press('Shift+Tab', 'Emoji');
    await press('Shift+Tab', 'Sticker');
    // At its edge Tab stays, and an arrow goes on at the other end.
    await press('Shift+Tab', 'Sticker');
    await press('ArrowLeft', 'Flags');
    await press('ArrowRight', 'Sticker');
    await board.item('hammer').focus();
    await page.keyboard.press('Enter');
    await board.search.waitFor({ state: 'detached' });
    assert.deepEqual((await board.told()).slice(0, 2), [
      ['onCustomEmojiSelect', 'mxc://example.org/hammer', 'hammer'],
      ['requestClose'],
    ]);
  }
);

check('Escape and a click beside it close the board', { open: false }, async (board, page) => {
  const before = page.locator('#before');
  await before.focus();
  await board.show();
  await page.keyboard.press('Escape');
  await board.search.waitFor({ state: 'detached' });
  assert.deepEqual(await board.told(), [['requestClose']]);
  await page.waitForTimeout(50);
  assert.equal(await board.focus(), 'nothing');

  // The focus comes back only where the host wants it.
  await before.focus();
  await board.show({ returnFocusOnDeactivate: true });
  await page.keyboard.press('Escape');
  await board.search.waitFor({ state: 'detached' });
  await eventually(() => board.focus(), 'Before');
  await board.told();

  // The click also does what it does beside the board.
  await board.show();
  await before.click();
  await board.search.waitFor({ state: 'detached' });
  assert.deepEqual(await board.told(), [['requestClose'], ['before']]);

  // Escape does not take what was typed.
  await board.show();
  await board.search.pressSequentially('ab');
  await page.keyboard.press('Escape');
  await eventually(async () => (await board.found())?.length > 0, true);
  assert.equal(await board.search.inputValue(), 'ab');
  assert.deepEqual(await board.told(), []);
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Escape');
  await board.search.waitFor({ state: 'detached' });
  assert.deepEqual(await board.told(), [['requestClose']]);

  // A host that takes the board away is told the same.
  await board.show();
  await board.hide();
  assert.deepEqual(await board.told(), [['requestClose']]);
});

check(
  'the column at the side goes to a group, and marks where the board stands',
  {},
  async (board, page) => {
    assert.deepEqual(await board.marked(), ['Recent']);
    for (const name of ['Flags', 'Food & Drinks', 'House', 'Recent', 'Symbols']) {
      await board.button(name).click();
      await eventually(() => board.marked(), [name]);
      // Its name stands at the top of what scrolls.
      await eventually(() => board.offset(name), 8, name);
    }
    // Only what is in sight, and a little more, is drawn.
    assert.ok((await board.groups()).length <= 6);
    await board.button('Recent').click();
    await eventually(() => board.marked(), ['Recent']);
    await page.mouse.move(150, 300);
    await page.mouse.wheel(0, 150);
    await eventually(() => board.marked(), [OWN]);
    await page.mouse.wheel(0, 5000);
    await eventually(() => board.marked(), ['Animals & Nature']);
  }
);

check(
  'the column at the side goes to a group also below what was found',
  {},
  async (board, page) => {
    await board.search.fill('e');
    await eventually(async () => (await board.found())?.length, 100);
    for (const name of ['Flags', 'Food & Drinks', 'House', 'Symbols', 'Recent']) {
      await board.button(name).click();
      await eventually(() => board.offset(name), 8, name);
      await eventually(() => board.marked(), [name]);
    }
    // Fewer rows above them move the groups, and the way to them.
    await board.search.fill('zebra');
    await board.finds('zebra', 'zebra');
    await board.button('Flags').click();
    await eventually(() => board.offset('Flags'), 8);
    // Resting there, the board stays there.
    await page.waitForTimeout(100);
    assert.equal(await board.offset('Flags'), 8);
  }
);

check('a button at the side says its name after a moment', {}, async (board, page) => {
  const tip = page.locator('#portalContainer').getByText('Tools', { exact: true });
  // Timed in the page, however slow the browser answers the suite.
  await page.evaluate(() => {
    window.tipAfter = new Promise((resolve) => {
      let from;
      const start = () => {
        from ??= performance.now();
      };
      window.addEventListener('mouseover', start, true);
      const named = (/** @type {Element} */ one) =>
        one.childElementCount === 0 && one.textContent === 'Tools';
      new MutationObserver((_, observer) => {
        const tips = document.querySelectorAll('#portalContainer *');
        if (from === undefined || !Array.from(tips).some(named)) return;
        observer.disconnect();
        window.removeEventListener('mouseover', start, true);
        resolve(performance.now() - from);
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });
  });
  await board.button('Tools').hover();
  await tip.waitFor();
  const after = await page.evaluate(() => window.tipAfter);
  assert.ok(after >= 200, `it came after ${after} ms`);
  const [text, button] = [await tip.boundingBox(), await board.button('Tools').boundingBox()];
  assert.ok(text.x + text.width < button.x, 'it stands to the left');
  await page.mouse.move(5, 700);
  await tip.waitFor({ state: 'detached' });
});

check('a pack is shown by its picture', {}, async (board, page) => {
  const drawn = (name) => board.button(name).getByRole('img').getAttribute('data-mxc');
  assert.equal(await drawn('Tools'), 'mxc://example.org/hammer');
  await page.evaluate(() =>
    window.emojiBoard.setOwnPack({
      pack: { display_name: 'Mine', avatar_url: 'mxc://example.org/face' },
      images: { zebra: { url: 'mxc://example.org/zebra' } },
    })
  );
  await board.button('Mine').waitFor();
  assert.equal(await drawn('Mine'), 'mxc://example.org/face');
  assert.equal(await board.button('Mine').getByRole('img').getAttribute('alt'), 'Mine');
});

check('a pack without a picture has that of the first it shows', {}, async (board, page) => {
  const picture = () => board.button(OWN).getByRole('img').getAttribute('data-mxc');
  // By the names, whatever order the pack has them in.
  await eventually(
    async () => (await board.groups())[1],
    [OWN, 'acorn', 'zebra'],
    'in the order of their names'
  );
  assert.equal(await picture(), 'mxc://example.org/acorn');
  await page.evaluate(() => window.emojiBoard.props({ tab: 'Sticker' }));
  await eventually(picture, 'mxc://example.org/acorn');
});

check('every pack keeps its own name, whatever is in it', {}, async (board, page) => {
  await page.evaluate(() =>
    window.emojiBoard.setOwnPack({
      pack: { display_name: 'Two\nlines' },
      images: { acorn: { url: 'mxc://example.org/acorn' } },
    })
  );
  await eventually(
    async () => (await board.groups(0)).slice(0, 5).flat(),
    ['Recent', 'Two\nlines', 'Tools', 'Tea Club', 'House']
  );
  assert.deepEqual((await board.sidebar()).slice(2, 5), ['Tools', 'Tea Club', 'House']);
});

check(
  'a group that is in sight already is marked when it is gone to',
  { open: { tab: 'Sticker' } },
  async (board, page) => {
    await page.evaluate(() => window.emojiBoard.setOwnPack(null));
    await eventually(() => board.sidebar(), ['Tea Club', 'Stamps', 'House']);
    // At the end of the list the last group does not come to the top.
    await board.button('Stamps').click();
    await eventually(() => board.marked(), ['Stamps']);
    await board.button('House').click();
    await eventually(() => board.marked(), ['House']);
    await board.quiet();
    assert.deepEqual(await board.marked(), ['House']);
    // Once others are in sight, the first of them is.
    await page.mouse.move(150, 300);
    await page.mouse.wheel(0, -5000);
    await eventually(() => board.marked(), ['Tea Club']);
  }
);

check('over what was found the first group is marked', {}, async (board) => {
  await board.search.fill('zebra');
  await board.finds('zebra', 'zebra');
  assert.deepEqual(await board.marked(), ['Recent']);
  await board.search.fill('nothing at all');
  await eventually(() => board.found(), []);
  assert.deepEqual(await board.marked(), ['Recent']);
});

check('a pack without a name has its room’s, as that is now', {}, async (board, page) => {
  await board.item('teapot').scrollIntoViewIfNeeded();
  await page.evaluate(() => window.emojiBoard.renameRoom('!club:example.org', 'Coffee Club'));
  await board.button('Coffee Club').waitFor();
  assert.equal((await board.groups())[3][0], 'Coffee Club');
  assert.equal(await board.group('Tea Club').count(), 0);
  // A pack with a name of its own keeps it.
  await page.evaluate(() => window.emojiBoard.renameRoom('!shed:example.org', 'Barn'));
  await board.quiet();
  assert.equal(await board.group('Tools').count(), 1);
});

check('of thousands of emoji those near are drawn', {}, async (board, page) => {
  await page.evaluate(() => window.emojiBoard.setManyEmoji(5000));
  await eventually(async () => (await board.groups(1))[1], [OWN, 'many_0001']);
  const drawn = () => page.locator('[data-emoji-data]').count();
  assert.ok((await drawn()) < 400, `${await drawn()} drawn at the top`);
  /** Scrolls there, and says whether an item is drawn at every place of the first row in sight. */
  const filled = (part) =>
    page.locator('[data-group-id]').evaluateAll(async ([group], share) => {
      let view = group.parentElement;
      while (!/auto|scroll/.test(getComputedStyle(view).overflowY)) view = view.parentElement;
      view.scrollTop = view.scrollHeight * share;
      await new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      });
      const { left, top, width, height } = view.getBoundingClientRect();
      return [0.2, 0.4, 0.6, 0.8].every((down) =>
        document
          .elementFromPoint(left + width / 2, top + height * down)
          ?.closest('button[data-emoji-data]')
      );
    }, part);
  for (const part of [0.3, 0.6, 0.45]) {
    assert.equal(await filled(part), true, `at ${part}`);
    assert.ok((await drawn()) < 400, `${await drawn()} drawn at ${part}`);
  }
  // The column at the side still leads to every group.
  await board.button('Flags').click();
  await board.item('chequered flag').waitFor();
  assert.deepEqual(await board.marked(), ['Flags']);
  await board.search.fill('many_4321');
  await board.finds('many_4321');
});

check('an emoji with the focus keeps it while the board is scrolled', {}, async (board, page) => {
  await page.evaluate(() => window.emojiBoard.setManyEmoji(5000));
  await board.item('many_0003').focus();
  await page.mouse.move(150, 300);
  await page.mouse.wheel(0, 9000);
  await board.quiet();
  assert.equal(await board.focus(), 'many_0003 emoji');
  // The keys go on from it, and the list goes back there; also with many at once.
  await page.keyboard.press('ArrowLeft');
  assert.equal(await board.focus(), 'many_0002 emoji');
  await page.mouse.wheel(0, 9000);
  await board.quiet();
  for (let i = 0; i < 40; i += 1) await page.keyboard.press('ArrowRight');
  assert.equal(await board.focus(), 'many_0042 emoji');
  await board.item('many_0003').focus();
  await page.keyboard.press('Enter');
  assert.deepEqual((await board.told())[0], [
    'onCustomEmojiSelect',
    'mxc://example.org/many_0003',
    'many_0003',
  ]);
});

check(
  'the pictures show also where media does not load by itself',
  { open: false },
  async (board, page) => {
    await page.evaluate(() =>
      localStorage.setItem('settings', JSON.stringify({ mediaAutoLoad: 'never' }))
    );
    await page.reload();
    await page.waitForFunction(() => window.emojiBoard);
    await board.show();
    await board.item('A striped horse').getByRole('img').waitFor();
    await board.button('Tools').getByRole('img').waitFor();
    await page.evaluate(() => window.emojiBoard.props({ tab: 'Sticker' }));
    await board.item('Waving').getByRole('img').waitFor();
  }
);

check(
  'the line at the bottom shows what is pointed at',
  { open: { stays: true } },
  async (board, page) => {
    assert.equal(await board.preview(), ':slight_smile:');
    await board.item('acorn').hover();
    assert.equal(await board.preview(), ':acorn:');
    await page.getByRole('img', { name: 'acorn', exact: true }).last().waitFor();
    // The next one follows a moment later, and the last one stays. Moved in
    // the page, as the moment is shorter than a slow browser takes to hover.
    await board.quiet();
    const [atFirst, soon] = await page.evaluate(async () => {
      for (const name of ['acorn', 'A striped horse']) {
        document
          .querySelector(`[aria-label="${name} emoji"]`)
          .dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      }
      const wait = (/** @type {number} */ ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms);
        });
      await wait(20);
      const shown = window.shownLine();
      await wait(300);
      return [shown, window.shownLine()];
    });
    assert.deepEqual([atFirst, soon], [':acorn:', ':zebra:']);
    await board.item('A striped horse').hover();
    await eventually(() => board.preview(), ':zebra:');
    await page.mouse.move(900, 700);
    await board.quiet();
    assert.equal(await board.preview(), ':zebra:');
    await board.item('grinning face').focus();
    assert.equal(await board.preview(), ':grinning:');
  }
);

/** A pack of emoji with these names. */
const pack = (/** @type {string[]} */ names) => ({
  images: Object.fromEntries(names.map((name) => [name, { url: `mxc://example.org/${name}` }])),
});
const numbered = (/** @type {string} */ name, count) =>
  Array.from({ length: count }, (_, index) => `${name}_${String(index + 1).padStart(2, '0')}`);

check(
  'a change of a pack leaves the board where it is scrolled to',
  { open: false },
  async (board, page) => {
    const club = (key, names) =>
      page.evaluate(
        ([stateKey, content]) =>
          window.emojiBoard.setRoomPack('!club:example.org', stateKey, content),
        /** @type {[string, any]} */ ([key, pack(names)])
      );
    const own = (names) =>
      page.evaluate((content) => window.emojiBoard.setOwnPack(content), pack(names));
    const wheel = async (by) => {
      await page.mouse.move(150, 300);
      await page.mouse.wheel(0, by);
      await board.quiet();
    };
    /** The top item in sight: its group, its shortcode and how far down it stands. */
    const top = () =>
      page.evaluate(() => {
        const items = Array.from(document.querySelectorAll('[data-group-id] button'));
        let view = items[0].parentElement;
        while (!/auto|scroll/.test(getComputedStyle(view).overflowY)) view = view.parentElement;
        const edge = view.getBoundingClientRect().top;
        const first = items.find((item) => item.getBoundingClientRect().bottom > edge);
        return [
          first.closest('[data-group-id]').getAttribute('data-group-id'),
          first.getAttribute('data-emoji-shortcode'),
          Math.round(first.getBoundingClientRect().top - edge),
        ];
      });
    const stays = async (what, change) => {
      const before = await top();
      await change();
      await board.quiet();
      const [group, shortcode] = before;
      const now = await page.evaluate(([id, name]) => {
        const item = document.querySelector(
          `[data-group-id="${id}"] [data-emoji-shortcode="${name}"]`
        );
        let view = item?.parentElement;
        if (!view) return undefined;
        while (!/auto|scroll/.test(getComputedStyle(view).overflowY)) view = view.parentElement;
        return Math.round(item.getBoundingClientRect().top - view.getBoundingClientRect().top);
      }, /** @type {string[]} */ ([group, shortcode]));
      assert.equal(now, before[2], `${what}: ${shortcode}`);
    };

    await own(numbered('own', 70));
    await board.show();
    // At its top it stays at its top, whatever comes there.
    await club('first', numbered('first', 3));
    await board.quiet();
    assert.equal(await board.offset('Recent'), 8);

    // Within a pack, which gets a row more and a row less before what is in sight.
    await wheel(400);
    assert.match(/** @type {string} */ ((await top())[1]), /^own_/);
    await stays('emoji before it', () => own([...numbered('a', 8), ...numbered('own', 70)]));
    await stays('fewer before it', () => own(numbered('own', 70)));

    // Far below the packs: one comes, grows, changes its name and goes.
    await wheel(1500);
    assert.equal((await top())[0], 'People');
    await stays('a pack that comes', () => club('new', numbered('new', 30)));
    await stays('a pack that grows', () => own(numbered('own', 90)));
    await stays('a pack that shrinks', () => own(numbered('own', 10)));
    await stays('a pack that grows by thousands', () => own(numbered('own', 2000)));
    await stays('and shrinks by them', () => own(numbered('own', 10)));
    await stays('a pack that goes', () => club('new', []));
    await stays('the emoji used most', () =>
      page.evaluate(() => window.emojiBoard.setRecent([], ['🎉']))
    );
    assert.deepEqual(await board.marked(), ['Smileys & People']);

    // Below what a search found, which changes with the pack.
    await own([]);
    await board.search.fill('chimney');
    await board.finds('chimney');
    await wheel(1500);
    await stays('more that is found', () => own(numbered('chimney', 30)));
    await eventually(async () => (await board.found())?.length, 31);
    await stays('less that is found', () => own([]));
    // At the top of what was found it stays there.
    await wheel(-9000);
    await own(numbered('chimney', 30));
    await board.quiet();
    assert.equal(await board.offset('Search Results'), 0);
  }
);

check('a change of a pack takes nothing off the screen', {}, async (board, page) => {
  await board.search.fill('a');
  await eventually(async () => (await board.found())?.length, 100);
  await board.search.fill('acor');
  await board.finds('acorn');
  await page.evaluate(() => {
    window.emojiBoard.watchHead();
    window.emojiBoard.setOwnPack({
      images: {
        acorn: { url: 'mxc://example.org/acorn' },
        acorns: { url: 'mxc://example.org/acorns' },
      },
    });
  });
  await board.finds('acorn', 'acorns');
  assert.deepEqual(await page.evaluate(() => window.emojiBoard.heads()), [
    'Search Results 1',
    'Search Results 2',
  ]);
  assert.equal(await board.search.inputValue(), 'acor');
  // A pack that comes is offered at once.
  await page.evaluate(() =>
    window.emojiBoard.setRoomPack('!club:example.org', 'new', {
      pack: { display_name: 'Spoons' },
      images: { ladle: { url: 'mxc://example.org/ladle' } },
    })
  );
  await board.button('Spoons').waitFor();
  // One that is written anew keeps the pictures it still has.
  await board.search.fill('');
  const ladle = await board.item('ladle').elementHandle();
  await page.evaluate(() =>
    window.emojiBoard.setRoomPack('!club:example.org', 'new', {
      pack: { display_name: 'Spoons' },
      images: {
        ladle: { url: 'mxc://example.org/ladle' },
        whisk: { url: 'mxc://example.org/whisk' },
      },
    })
  );
  await board.item('whisk').waitFor();
  assert.equal(await ladle.evaluate((one) => one.isConnected), true, 'it is not drawn anew');
});

check('the search box waits for a tap on a phone and a tablet', { open: false }, async () => {
  for (const [userAgent, expected] of [
    [PHONE, 'nothing'],
    [TABLET, 'nothing'],
    [undefined, 'search'],
  ]) {
    const context = await browser.newContext({ userAgent });
    const page = await context.newPage();
    await page.goto(`${base}/tests/emoji-board.html`);
    const board = new Board(page);
    await page.waitForFunction(() => window.emojiBoard);
    await board.show();
    assert.equal(await board.focus(), expected, userAgent);
    await context.close();
  }
});

check('in a sheet the sheet takes the keys', { open: { host: 'drawer' } }, async (board, page) => {
  // Tab goes round, as in any sheet, and does not stay at the edge.
  await board.search.focus();
  await page.keyboard.press('Shift+Tab');
  assert.equal(await board.focus(), 'Flags');
  await page.keyboard.press('Tab');
  assert.equal(await board.focus(), 'search');
  await page.keyboard.press('Escape');
  await board.search.waitFor({ state: 'detached' });
  await board.show({ host: 'drawer' });
  await page.locator('[data-vaul-overlay]').click({ position: { x: 5, y: 5 } });
  await board.search.waitFor({ state: 'detached' });
});

check('the board closes on Escape also while it loads', { open: false }, async (board, page) => {
  /** @type {() => void} */
  let go;
  const held = new Promise((resolve) => {
    go = () => resolve(undefined);
  });
  await page.route(/\/EmojiBoard(-[^/]*\.js|\.tsx)/, async (route) => {
    await held;
    await route.continue();
  });
  await page.evaluate(() => window.emojiBoard.show());
  await page.waitForTimeout(100);
  await page.keyboard.press('Escape');
  await eventually(() => board.told(), [['requestClose']]);
  go();
  await board.show();
});

check(
  'a board that cannot be loaded closes, and loads the next time',
  { open: false },
  async (board, page) => {
    const code = /\/EmojiBoard(-[^/]*\.js|\.tsx)/;
    await page.route(code, (route) => route.abort());
    await page.evaluate(() => window.emojiBoard.show());
    await eventually(() => board.told(), [['requestClose']]);
    assert.deepEqual(await page.evaluate(() => window.emojiBoard.notices()), [
      "The emoji picker couldn't be loaded. Check your connection and try again.",
    ]);
    await page.unroute(code);
    await board.show();
  }
);

check('opening the board looks for pictures nobody needs, once', {}, async (board, page) => {
  const asked = () =>
    page.evaluate(
      () =>
        window.mockBackend
          .calls()
          .filter(({ params }) => /** @type {any} */ (params)?.path?.endsWith('/joined_rooms'))
          .length
    );
  await eventually(asked, 1);
  await board.hide();
  await board.show();
  await board.quiet();
  assert.equal(await asked(), 1);
});

check(
  'the emoji data is read when it is wanted, and kept',
  { query: '?catalog=1', open: false },
  async (_, page) => {
    const renders = () => page.evaluate(() => window.emojiBoard.catalog.renders());
    const loaded = () => page.evaluate(() => window.emojiBoard.catalog.loaded());
    await page.getByText('none', { exact: true }).waitFor();
    await page.waitForTimeout(100);
    assert.equal(await loaded(), false, 'nobody asked for it');
    // A load that fails leaves the reader without it, and the next one loads.
    const code = /\/emoji-catalog(-[^/]*\.js|\.ts)/;
    await page.route(code, (route) => route.abort());
    const refused = page.waitForEvent('requestfailed', (request) => code.test(request.url()));
    await page.getByRole('button', { name: 'Enable' }).click();
    // Whoever asks while it still loads shares that load.
    await refused;
    await page.waitForTimeout(100);
    assert.equal(await loaded(), false);
    await page.getByText('none', { exact: true }).waitFor();
    await page.unroute(code);
    await page.evaluate(() => window.emojiBoard.catalog.forget());
    const mount = page.getByRole('button', { name: 'Mount' });
    await mount.click();
    await mount.click();
    await page.getByText('true', { exact: true }).waitFor();
    const given = await renders();
    assert.equal(given[0], 'none');
    assert.equal(given.at(-1), 'data');
    assert.equal(await page.evaluate(() => window.emojiBoard.catalog.same()), true);
    // From now on it is there from the first render.
    await page.evaluate(() => window.emojiBoard.catalog.forget());
    await mount.click();
    await mount.click();
    await page.getByText('true', { exact: true }).waitFor();
    assert.deepEqual(new Set(await renders()), new Set(['data']));
  }
);

check(
  'emoji data that others loaded is given also where it is not wanted yet',
  { query: '?catalog=1', open: false },
  async (_, page) => {
    await page.getByText('none', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.emojiBoard.catalog.load()), true);
    await page.getByRole('button', { name: 'Mount' }).click();
    await page.getByRole('button', { name: 'Mount' }).click();
    await page.getByText('true', { exact: true }).waitFor();
  }
);

const failed = [];
try {
  for (const { name, setup, run } of checks) {
    if (only && !name.includes(only)) continue;
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      locale: 'en-US',
      ...setup.options,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const started = Date.now();
    try {
      await page.addInitScript(defineShownLine);
      await page.goto(`${base}/tests/emoji-board.html${setup.query ?? ''}`);
      await page.waitForFunction(() => window.emojiBoard);
      const board = new Board(page, setup.query !== undefined);
      if (setup.open !== false) await board.show(setup.open);
      await run(board, page);
      assert.deepEqual(errors, []);
      assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
      console.log(`PASS ${name} (${Date.now() - started} ms)`);
    } catch (error) {
      failed.push(name);
      console.error(`FAIL ${name}`);
      console.error(error);
    }
    await context.close();
  }
} finally {
  await browser.close();
}
assert.deepEqual(failed, []);
