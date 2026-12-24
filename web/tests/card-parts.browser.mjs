import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { assertStyles, box, styles } from './support/seen.mjs';

const browser = await openHarnessBrowser(process.env.CARD_PARTS_TEST_BROWSER ?? 'msedge');
const base = process.env.CARD_PARTS_TEST_URL ?? 'http://127.0.0.1:8086';
const THEMES = ['light', 'dark'];
const COLORS = [
  'Background',
  'Surface',
  'SurfaceVariant',
  'Primary',
  'Secondary',
  'Success',
  'Warning',
  'Critical',
];
const NONE = 'rgba(0, 0, 0, 0)';
const errors = [];

const open = async (
  view,
  { width = 1280, height = 900, theme = 'dark', query = '', prepare = undefined, ...options } = {}
) => {
  const page = await browser.newPage({ viewport: { width, height }, ...options });
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (error) => errors.push(`${view}: ${error.message}`));
  // A property React does not know, or one that is not for the DOM.
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) {
      errors.push(`${view}: ${message.text()}`);
    }
  });
  await prepare?.(page);
  await page.goto(`${base}/tests/card-parts.html?view=${view}&theme=${theme}${query}`);
  await page.locator('#root > *').first().waitFor();
  return page;
};
const theme = (page, name) => page.evaluate((role) => window.cardParts.themeValue(role), name);
const change = (page, what) => page.evaluate((given) => window.cardParts.set(given), what);
const seen = (page, name) => page.evaluate((what) => window.cardParts.seen(what), name);
const tagOf = (locator) => locator.evaluate((el) => el.localName);
const background = async (locator) => (await styles(locator, 'backgroundColor')).backgroundColor;

/** The colors of every surface, at rest and under the pointer and keyboard. */
const colors = async (name) => {
  const page = await open('colors', { theme: name });
  const dim = await page.evaluate(() => window.cardParts.disabledOpacity());
  for (const variant of COLORS) {
    const role = (what) => theme(page, `${variant}.${what}`);
    const [rest, hover, active] = [
      await role('Container'),
      await role('ContainerHover'),
      await role('ContainerActive'),
    ];
    const part = (what) => page.getByTestId(`${what}-${variant}`);
    const say = (what) => `${variant} ${what} in ${name}`;
    for (const what of ['button', 'box']) {
      await assertStyles(say(what), part(what), {
        backgroundColor: rest,
        color: await role('OnContainer'),
        borderTopColor: await role('ContainerLine'),
        outlineColor: await role('ContainerLine'),
        borderTopWidth: '0px',
        marginTop: '0px',
        paddingLeft: '0px',
        boxSizing: 'border-box',
        opacity: '1',
      });
    }
    await part('button').hover();
    assert.equal(await background(part('button')), hover, say('under the pointer'));
    await page.mouse.down();
    assert.equal(await background(part('button')), active, say('held down'));
    await page.mouse.up();
    await page.mouse.move(0, 0);
    // Pressed with the pointer, it has the focus but shows no sign of it.
    assert.equal(await background(part('button')), rest, say('after a click'));
    assert.equal(await background(part('pressed')), active, say('pressed'));
    // Disabled, it does not answer the pointer either.
    for (const where of ['', ', under the pointer', ', held down']) {
      if (where) await part('disabled').hover({ force: true });
      if (where === ', held down') await page.mouse.down();
      await assertStyles(say(`disabled${where}`), part('disabled'), {
        opacity: dim,
        backgroundColor: rest,
      });
    }
    await page.mouse.up();
    await page.mouse.move(0, 0);
    // What is no button does not answer the pointer, but does the keyboard.
    await part('box').hover();
    assert.equal(await background(part('box')), rest, say('box under the pointer'));
    await page.mouse.move(0, 0);
    await part('pressed').hover();
    assert.equal(await background(part('pressed')), hover, say('pressed, under the pointer'));
    // The same color as one that is not pressed, so something else tells them apart.
    const look = async (what) => {
      await part(what).hover();
      return styles(part(what), 'backgroundColor', 'boxShadow', 'outlineStyle');
    };
    assert.notDeepEqual(
      await look('pressed'),
      await look('button'),
      say('pressed or not, under the pointer')
    );
    await page.mouse.move(0, 0);
    assert.equal((await styles(part('pressed'), 'boxShadow')).boxShadow, 'none', say('pressed'));
    await part('pressed').focus();
    await page.keyboard.press('Shift+Tab');
    assert.equal(await background(part('button')), hover, say('reached by keyboard'));
    await page.keyboard.press('Tab');
    assert.equal(await background(part('pressed')), active, say('pressed, reached by keyboard'));
    await page.keyboard.press('Tab');
    assert.equal(await background(part('focusable')), hover, say('box reached by keyboard'));
    await page.mouse.click(1, 1);
  }
  await page.close();
  console.log(`colors: eight surfaces and their states in ${name}`);
};

const corners = (page, id) =>
  page.getByTestId(id).evaluate((el) => {
    const computed = getComputedStyle(el);
    return [
      computed.borderTopLeftRadius,
      computed.borderTopRightRadius,
      computed.borderBottomRightRadius,
      computed.borderBottomLeftRadius,
    ].map(parseFloat);
  });

/** Cards that follow one another round only the outer corners of the run. */
const cards = async () => {
  const page = await open('cards');
  const top = [8, 8, 0, 0];
  const bottom = [0, 0, 8, 8];
  assert.deepEqual(await corners(page, 'run-0'), top);
  assert.deepEqual(await corners(page, 'run-1'), [0, 0, 0, 0]);
  assert.deepEqual(await corners(page, 'run-2'), bottom);
  await change(page, { cards: 4 });
  await page.getByTestId('run-3').waitFor();
  assert.deepEqual(await corners(page, 'run-2'), [0, 0, 0, 0], 'no longer the last');
  assert.deepEqual(await corners(page, 'run-3'), bottom);
  await change(page, { cards: 1 });
  await page.getByTestId('run-1').waitFor({ state: 'detached' });
  assert.deepEqual(await corners(page, 'run-0'), [8, 8, 8, 8], 'alone it rounds all four');
  // Something else between two cards ends one run and starts another.
  assert.deepEqual(await corners(page, 'split-0'), top);
  assert.deepEqual(await corners(page, 'split-1'), bottom);
  assert.deepEqual(await corners(page, 'split-2'), top);
  assert.deepEqual(await corners(page, 'split-3'), bottom);
  assert.deepEqual(await corners(page, 'radii-0'), [0, 0, 0, 0]);
  assert.deepEqual(await corners(page, 'radii-500'), [12, 12, 12, 12]);

  for (const id of ['run-0', 'split-0']) {
    await assertStyles(id, page.getByTestId(id), {
      display: 'flex',
      borderTopWidth: '0px',
      borderRightWidth: '0px',
      borderBottomWidth: '0px',
      borderLeftWidth: '0px',
      paddingTop: '0px',
    });
  }
  assert.equal(
    await background(page.getByTestId('run-0')),
    await theme(page, 'SurfaceVariant.Container')
  );
  assert.equal(
    await background(page.getByTestId('split-0')),
    await theme(page, 'Surface.Container'),
    'without a color it is the surface'
  );

  const button = page.getByRole('button', { name: 'One Two' });
  await assertStyles('a card that is a button', button, {
    cursor: 'pointer',
    paddingTop: '5px',
    flexDirection: 'column',
    rowGap: '12px',
    backgroundColor: await theme(page, 'Primary.Container'),
  });
  assert.equal(await button.evaluate((el) => el.classList.contains('own')), true);
  assert.equal((await page.evaluate(() => window.cardParts.refs())).sequence, 'card-button');
  await button.click();
  assert.deepEqual(await seen(page, 'click'), ['card']);
  await change(page, { own: 'Critical' });
  await page.mouse.move(0, 0);
  assert.equal(await background(button), await theme(page, 'Critical.Container'));
  await page.close();
  console.log('cards: corners of a run, sizes of corner, colors, a card as a button');
};

const cutouts = async () => {
  for (const name of THEMES) {
    const page = await open('cards', { theme: name });
    const cutout = page.getByTestId('cutout');
    await assertStyles(`a cutout in ${name}`, cutout, {
      borderTopLeftRadius: '4px',
      borderBottomRightRadius: '4px',
      borderTopWidth: '1px',
      borderBottomWidth: '1px',
      borderLeftWidth: '1px',
      borderTopStyle: 'solid',
      borderTopColor: await theme(page, 'Surface.ContainerLine'),
      backgroundColor: await theme(page, 'Surface.Container'),
      color: await theme(page, 'Surface.OnContainer'),
      overflowX: 'hidden',
      overflowY: 'hidden',
      paddingTop: '6px',
      display: 'block',
    });
    assert.equal(await cutout.evaluate((el) => el.classList.contains('own')), true);
    for (const variant of ['Background', 'Surface', 'Success', 'Critical']) {
      await assertStyles(`a ${variant} cutout`, page.getByTestId(`cutout-${variant}`), {
        backgroundColor: await theme(page, `${variant}.Container`),
        borderTopColor: await theme(page, `${variant}.ContainerLine`),
        color: await theme(page, `${variant}.OnContainer`),
      });
    }
    assert.equal(await tagOf(page.getByTestId('cutout-Surface')), 'section', 'as asked for');
    await page.close();
  }
  console.log('cutouts: line, corners and colors in both themes');
};

/** A setting: its words, and the control beside or below them. */
const tiles = async () => {
  for (const [width, room, phone] of /** @type {[number, number, boolean][]} */ ([
    [390, 358, true],
    [750, 600, true],
    [751, 600, false],
    [900, 600, false],
    [1280, 600, false],
  ])) {
    const page = await open('tiles', { width });
    const at = (id) => box(page.getByTestId(id));
    const text = (words) => page.getByText(words, { exact: true });
    const what = `at ${width} px`;
    const right = 16 + room;

    // A small control stays beside its text everywhere, in the middle.
    const tile = await at('tile');
    const before = await at('tile-before');
    const after = await at('tile-after');
    const title = await box(text('Title'));
    const line = await box(text('Description'));
    const children = await at('tile-children');
    assert.equal(before.left, 16);
    assert.equal(after.right, right, `a switch at the end ${what}`);
    assert.equal(title.left, before.right + 12);
    assert.equal(title.right, after.left - 12, `the text takes what is left ${what}`);
    assert.equal(line.top, title.bottom + 4);
    assert.equal(children.top, line.bottom + 4);
    for (const control of [before, after]) {
      assert.equal(control.top - tile.top, tile.bottom - control.bottom, `in the middle ${what}`);
    }

    // One that does not fit goes below the text on a phone, and only there.
    const wide = await at('tile-wide-after');
    const words = await box(text('Wide title'));
    if (phone && room < 400) {
      assert.equal(wide.left, 16, `below the text ${what}`);
      assert.ok(wide.top > words.bottom, `below the text ${what}`);
      assert.equal(words.width, room, `the text keeps the width ${what}`);
    } else if (!phone) {
      assert.equal(wide.right, right, `beside the text ${what}`);
      assert.equal(words.width, room - 220 - 12, `the text gives way ${what}`);
    }

    // The text has a claim to most of the width, whatever its length.
    if (phone && room < 400) {
      const few = await box(text('Few'));
      assert.ok((await at('tile-short-after')).top > few.bottom, `below few words ${what}`);
      const many = await box(text('Many'));
      assert.equal((await at('tile-small-after')).right, right, `beside many words ${what}`);
      assert.equal(many.width, room - 120 - 12, `beside many words ${what}`);
    }

    // Asked to stack, the control has a line of its own at any width.
    const stack = await at('tile-stack');
    const own = await at('tile-stack-after');
    const heading = await box(text('Stacked title'));
    assert.deepEqual([own.left, own.width], [16, room], `stacked ${what}`);
    assert.equal(own.bottom, stack.bottom);
    assert.equal((await at('tile-stack-before')).top, heading.top, 'the icon is at the top');
    assert.equal(heading.right, right);
    const details = await box(page.getByTestId('tile-stack').locator('p').last());
    assert.equal(own.top, details.bottom + 12);

    // As high as its one line of text, which each engine rounds its own way.
    const oneLine = await page.getByTestId('tile-bare').evaluate((el) => {
      const alone = document.body.appendChild(document.createElement('div'));
      alone.style.font = getComputedStyle(el).font;
      alone.textContent = el.textContent;
      const { height } = alone.getBoundingClientRect();
      alone.remove();
      return height;
    });
    assert.equal(
      (await at('tile-bare')).height,
      oneLine,
      'nothing stands in for what is not given'
    );
    // A word longer than the tile is broken, not cut off or let out.
    const fits = await page
      .getByTestId('tile-long')
      .evaluate((el) => el.scrollWidth <= el.clientWidth);
    assert.equal(fits, true, `a long word ${what}`);
    await page.close();
  }

  const page = await open('tiles');
  await assertStyles('the title', page.getByText('Title', { exact: true }), {
    fontSize: '14px',
    lineHeight: '20px',
    fontWeight: '400',
    opacity: '1',
  });
  await assertStyles('the description', page.getByText('Description', { exact: true }), {
    fontSize: '12px',
    lineHeight: '18px',
    fontWeight: '400',
    opacity: '0.75',
  });
  await page.close();
  console.log('tiles: text, and controls beside and below it, on both sides of 750 px');
};

/** A notice in a card of its own color. */
const infos = async () => {
  for (const name of THEMES) {
    const page = await open('tiles', { theme: name });
    for (const [id, variant] of [
      ['info', 'Critical'],
      ['info-plain', 'Surface'],
      ['info-variant', 'SurfaceVariant'],
    ]) {
      await assertStyles(`${id} in ${name}`, page.locator(`[data-testid="${id}"] > *`), {
        paddingTop: '8px',
        paddingRight: '8px',
        paddingBottom: '8px',
        paddingLeft: '8px',
        borderTopLeftRadius: '4px',
        borderTopWidth: '1px',
        borderLeftWidth: '1px',
        borderTopStyle: 'solid',
        borderTopColor: await theme(page, `${variant}.ContainerLine`),
        backgroundColor: await theme(page, `${variant}.Container`),
        color: await theme(page, `${variant}.OnContainer`),
      });
    }
    await page.close();
  }

  for (const width of [390, 1280]) {
    const page = await open('tiles', { width });
    const at = (id) => box(page.getByTestId(id));
    const text = (words) => box(page.getByText(words, { exact: true }));
    const card = await at('info');
    const title = await text('Card title');
    const line = await text('Card description');
    const after = await at('info-after');
    const children = await at('info-children');
    assert.deepEqual([title.left, title.top], [card.left + 9, card.top + 9]);
    assert.equal(line.top, title.bottom + 4);
    assert.equal(after.right, card.right - 9);
    assert.equal(title.right, after.left - 8);
    assert.equal((after.top + after.bottom) / 2, (title.top + line.bottom) / 2, 'in the middle');
    assert.equal(children.top, line.bottom + 12);
    assert.equal(children.width, card.width - 18);
    assert.equal((await at('info-plain')).height, 34, 'a title alone');
    assert.equal((await at('info-variant')).height, 36, 'a description alone');

    const stack = await at('info-stack');
    const own = await at('info-stack-after');
    assert.deepEqual([own.left, own.right], [stack.left + 9, stack.right - 9]);
    assert.equal(own.bottom, stack.bottom - 9);
    const details = await box(page.getByTestId('info-stack').locator('p').last());
    assert.equal(own.top, details.bottom + 8);
    assert.equal(
      await page.getByTestId('info-long').evaluate((el) => el.scrollWidth <= el.clientWidth),
      true
    );
    await page.close();
  }

  const page = await open('tiles');
  await assertStyles('the title', page.getByText('Card title'), {
    fontSize: '12px',
    lineHeight: '16px',
    fontWeight: '600',
  });
  await assertStyles('the description', page.getByText('Card description'), {
    fontSize: '12px',
    lineHeight: '18px',
    fontWeight: '400',
    opacity: '1',
  });
  await page.close();
  console.log('notices: colors, distances, and an action beside or below');
};

/** Pictures of people and rooms, and what stands in for them. */
const avatars = async () => {
  const who = [
    ['user', '@someone:example.org', 'Someone'],
    ['room', '!room:example.org', 'A room'],
  ];
  for (const name of THEMES) {
    const page = await open('avatars', { theme: name });
    for (const [id, owner] of who) {
      const fallback = page.locator(`[data-testid="${id}"] > *`);
      await assertStyles(`${id} without a picture in ${name}`, fallback, {
        backgroundColor: await page.evaluate((one) => window.cardParts.idColor(one), owner),
        color: await theme(page, 'Surface.Container'),
        textTransform: 'capitalize',
        width: '42px',
        height: '42px',
      });
      const frame = await box(page.getByTestId(id));
      const initial = await box(page.getByTestId(`${id}-initial`));
      assert.ok(
        Math.abs(initial.left - frame.left - (frame.right - initial.right)) < 0.1,
        'its letter is in the middle'
      );
      assert.equal(await page.locator(`[data-testid="${id}"] img`).count(), 0);
    }
    assert.equal(await page.locator('[data-testid="user"] > .own').count(), 1);
    await page.close();
  }

  const picture = await readFile(new URL('./fixtures/pack-media/small.png', import.meta.url));
  /** A picture on the account's homeserver. */
  const media = (name) =>
    `https://matrix.example.org/_matrix/client/v1/media/download/example.org/${name}`;
  /** @type {string[]} */
  const asked = [];
  let release = () => {};
  const held = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  let releaseNext = () => {};
  const heldNext = new Promise((resolve) => {
    releaseNext = () => resolve(undefined);
  });
  const page = await open('avatars', {
    query: `&src=${encodeURIComponent(media('slow'))}`,
    prepare: async (it) => {
      const headers = { 'access-control-allow-origin': '*' };
      await it.route('https://matrix.example.org/**', async (route) => {
        const { pathname } = new URL(route.request().url());
        asked.push(pathname.split('/').pop());
        if (pathname.endsWith('/broken')) {
          await route.fulfill({ status: 404, headers, body: '' });
          return;
        }
        if (pathname.endsWith('/slow')) await held;
        if (pathname.endsWith('/next')) await heldNext;
        if (pathname.endsWith('/never')) return;
        await route.fulfill({ contentType: 'image/png', headers, body: picture });
      });
      await it.route('https://pictures.example.org/**', async (route) => {
        asked.push(route.request().url());
        await route.fulfill({ contentType: 'image/png', headers, body: picture });
      });
    },
  });
  // The letter stays until the picture can be drawn.
  while (!asked.includes('slow')) await page.waitForTimeout(25);
  for (const [id] of who) {
    await page.getByTestId(`${id}-initial`).waitFor();
    assert.equal(await page.locator(`[data-testid="${id}"] img`).count(), 0);
  }
  release();
  for (const [id, , alt] of who) {
    const image = page.locator(`[data-testid="${id}"] img`);
    await page.waitForFunction((one) => {
      const el = document.querySelector(`[data-testid="${one}"] img`);
      return el && getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)';
    }, id);
    assert.equal(await image.getAttribute('alt'), alt);
    assert.equal(await image.getAttribute('draggable'), 'false');
    assert.equal(await image.getAttribute('decoding'), 'async');
    await assertStyles(`${id} with a picture`, image, {
      backgroundColor: NONE,
      width: '42px',
      height: '42px',
      objectFit: 'cover',
    });
    assert.equal(await page.getByTestId(`${id}-initial`).count(), 0);
  }
  assert.equal(await page.locator('[data-testid="user"] img.own').count(), 1);
  // Another picture takes the place of the first once it has loaded: until
  // then that one stays, the same element without a frame of the letter.
  const images = page.locator('[data-testid="user"] img, [data-testid="room"] img');
  const first = await images.evaluateAll((all) =>
    all.map((el) => {
      el.setAttribute('data-first', '');
      return el.getAttribute('src');
    })
  );
  const letters = await page.evaluateHandle(() => {
    let count = 0;
    new MutationObserver(() => {
      count += document.querySelectorAll('[data-testid$="-initial"]').length;
    }).observe(document.body, { childList: true, subtree: true });
    return () => count;
  });
  const shown = () =>
    images.evaluateAll((all) =>
      all.map((el) => [
        el.getAttribute('src'),
        el.hasAttribute('data-first'),
        el.getAttribute('data-image-loaded'),
      ])
    );
  await change(page, { src: media('next') });
  while (!asked.includes('next')) await page.waitForTimeout(25);
  await page.waitForTimeout(100);
  assert.deepEqual(
    await shown(),
    first.map((src) => [src, true, 'true']),
    'the picture stays while the next is on its way'
  );
  releaseNext();
  await page.waitForFunction((before) => {
    const all = [...document.querySelectorAll('img[data-first][data-image-loaded="true"]')];
    return all.length === 2 && all.every((el) => !before.includes(el.getAttribute('src')));
  }, first);
  assert.equal(await letters.evaluate((count) => count()), 0, 'no letter in between');
  // Someone else in the same place never has the picture of the one before.
  await change(page, {
    src: media('never'),
    userId: '@other:example.org',
    roomId: '!other:example.org',
  });
  for (const [id] of who) {
    await page.getByTestId(`${id}-initial`).waitFor();
    assert.equal(await page.locator(`[data-testid="${id}"] img`).count(), 0);
  }
  // Nor does one whose picture is removed keep it.
  await change(page, { src: media('again') });
  for (const [id] of who) await page.locator(`[data-testid="${id}"] img`).waitFor();
  await change(page, { src: undefined });
  assert.equal(await images.count(), 0, 'a removed picture is gone at once');
  await change(page, { src: media('again') });
  for (const [id] of who) await page.locator(`[data-testid="${id}"] img`).waitFor();
  // Where it is not known whose picture it is, the next can be of another room.
  await change(page, { roomId: '' });
  const nobody = page.locator('[data-testid="room"] img');
  await nobody.waitFor();
  await change(page, { src: media('never') });
  await page.getByTestId('room-initial').waitFor();
  assert.equal(await nobody.count(), 0);
  await change(page, { roomId: '!other:example.org', src: media('again') });
  for (const [id] of who) await page.locator(`[data-testid="${id}"] img`).waitFor();
  // One that cannot be shown leaves the letter in its place.
  const refused = page.waitForResponse((response) => /\/broken(\?|$)/.test(response.url()));
  await change(page, { src: media('broken') });
  await refused;
  for (const [id] of who) {
    await page.getByTestId(`${id}-initial`).waitFor();
    assert.equal(await page.locator(`[data-testid="${id}"] img`).count(), 0);
  }
  // One of another website has no picture, and that website is not asked.
  await change(page, { src: media('again') });
  for (const [id] of who) await page.locator(`[data-testid="${id}"] img`).waitFor();
  await change(page, { src: 'https://pictures.example.org/elsewhere.png' });
  for (const [id] of who) {
    await page.getByTestId(`${id}-initial`).waitFor();
    assert.equal(await page.locator(`[data-testid="${id}"] img`).count(), 0);
  }
  await page.waitForTimeout(500);
  assert.deepEqual(
    asked.filter((one) => one.startsWith('https:')),
    []
  );
  await change(page, { src: undefined });
  await page.getByTestId('user-initial').waitFor();

  const icons = await page.getByTestId('icon-pair').evaluateAll((pairs) =>
    pairs.map((pair) => {
      const [shown, expected] = [...pair.children];
      return {
        name: pair.getAttribute('data-name'),
        same: shown.outerHTML === expected.outerHTML,
      };
    })
  );
  assert.equal(icons.length, 9);
  icons.forEach(({ name, same }) => assert.equal(same, true, `the icon of a ${name}`));
  await page.close();
  console.log('avatars: letters, pictures on their way, shown and broken; the icons of rooms');
};

/** The button back to the top shows once the top is out of sight. */
const scrollTop = async () => {
  const page = await open('scroll');
  const button = page.getByTestId('scroll-top');
  const scrollTo = (top) =>
    page.getByTestId('scroller').evaluate((el, value) => {
      el.scrollTop = value;
    }, top);
  const told = (name, count) =>
    page.waitForFunction(
      ([listener, length]) => window.cardParts.seen(String(listener)).length === length,
      [name, count]
    );
  await told('first', 1);
  assert.deepEqual(await seen(page, 'first'), [true], 'it starts at the top');
  assert.equal(await button.count(), 0);
  assert.deepEqual(await seen(page, 'button'), [], 'it does not flash at the start');
  assert.equal((await page.evaluate(() => window.cardParts.refs())).scrollTop, undefined);
  // A list that is itself out of the window's sight is still at its top.
  await change(page, { away: true });
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
  assert.equal(await button.count(), 0);
  await change(page, { away: false });

  // A part of the anchor in sight is still the top.
  await scrollTo(60);
  await scrollTo(90);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
  assert.equal(await button.count(), 0);

  await scrollTo(400);
  await button.waitFor();
  assert.deepEqual(await seen(page, 'first'), [true, false]);
  assert.equal((await page.evaluate(() => window.cardParts.refs())).scrollTop, 'scroll-top');
  assert.equal(await tagOf(button), 'nav', 'the element asked for');
  await assertStyles('the button', button, {
    position: 'absolute',
    zIndex: '100',
    animationDuration: '0.1s',
  });
  await button.evaluate((el) => Promise.all(el.getAnimations().map((one) => one.finished)));
  const shown = await box(button);
  assert.deepEqual(
    [shown.top, shown.left, shown.right],
    [8, 184, 216],
    'at the top, in the middle'
  );
  assert.equal(await button.evaluate((el) => el.classList.contains('own')), true);

  await scrollTo(0);
  await button.waitFor({ state: 'detached' });
  assert.deepEqual(await seen(page, 'first'), [true, false, true]);

  // Another listener takes over, and hears at once where the list stands.
  await scrollTo(400);
  await button.waitFor();
  await change(page, { listener: 'second' });
  await told('second', 1);
  assert.deepEqual(await seen(page, 'second'), [false]);
  await change(page, { shown: false });
  await button.waitFor({ state: 'detached' });
  await scrollTo(0);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
  assert.deepEqual(await seen(page, 'second'), [false], 'nothing is told once it is gone');
  assert.equal((await seen(page, 'first')).length, 4);
  await page.close();
  console.log('back to the top: shown, hidden, told and gone');
};

/** Text that breaks or is cut to lines, rows of a list, small state, the badge. */
const helpers = async () => {
  const page = await open('helpers');
  const at = (id) => box(page.getByTestId(id));
  const broken = page.getByTestId('break');
  assert.equal(await broken.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  assert.ok((await at('break')).height > 20);
  for (const [id, height] of /** @type {[string, number][]} */ ([
    ['clamp-3', 60],
    ['clamp-short', 20],
  ])) {
    assert.equal((await at(id)).height, height, id);
    await assertStyles(id, page.getByTestId(id), { overflowX: 'hidden', overflowY: 'hidden' });
  }
  assert.equal(
    await page.getByTestId('clamp-3').evaluate((el) => el.scrollHeight > el.clientHeight),
    true,
    'the rest is cut off'
  );

  const list = await box(page.getByTestId('tile').locator('..'));
  const row = page.getByTestId('tile');
  const { top, left, width } = await at('tile');
  assert.deepEqual([top - list.top, left - list.left, width], [60, 0, 300]);
  assert.equal(await row.getAttribute('data-index'), '4', 'measured by its place in the list');
  assert.equal((await page.evaluate(() => window.cardParts.refs())).tile, 'tile');
  assert.equal(await row.evaluate((el) => el.classList.contains('own')), true);
  await assertStyles('a row', row, { position: 'absolute', paddingBottom: '4px' });
  assert.equal((await at('tile-moved')).top - list.top, 130, 'a place of its own wins');
  assert.equal(await tagOf(page.getByTestId('tile-moved')), 'section', 'the element asked for');

  // State that belongs to a place in the page, and to nothing above it.
  const count = page.getByRole('button', { name: /^Count/ });
  const other = page.getByRole('button', { name: /^Other/ });
  assert.equal(await count.textContent(), 'Count 5');
  assert.equal(await page.getByTestId('plain').textContent(), 'plain');
  assert.equal(await page.getByTestId('undefined').textContent(), 'undefined');
  const above = (await seen(page, 'Count parent')).length;
  await count.click();
  await count.click();
  assert.equal(await count.textContent(), 'Count 7');
  assert.equal(await other.textContent(), 'Other 1');
  assert.equal((await seen(page, 'Count parent')).length, above, 'nothing above it renders');
  assert.equal(await page.evaluate(() => window.cardParts.same('Count setter')), true);
  await change(page, { initial: 50 });
  assert.equal(await count.textContent(), 'Count 7', 'a new start changes nothing');
  assert.deepEqual(await seen(page, 'Count initial'), [5], 'it is asked for once');
  await change(page, { version: 1 });
  await page.getByRole('button', { name: 'Count 50' }).waitFor();
  await change(page, { owner: false });
  await count.waitFor({ state: 'detached' });

  const badge = page.getByText('Beta', { exact: true });
  const tip = page.getByRole('tooltip');
  assert.equal(await tip.count(), 0);
  await badge.hover();
  await tip.waitFor();
  assert.equal(
    (await tip.innerText()).replace(/\s*\n\s*/g, '|'),
    'Notice|This feature is under testing and may change over time.'
  );
  const place = await box(tip);
  const mark = await badge.evaluate((el) => {
    const around = el.closest('[tabindex="0"]');
    if (!around) throw new Error('The badge cannot be reached by keyboard');
    const { right, top: up, bottom } = around.getBoundingClientRect();
    return { right, middle: (up + bottom) / 2, height: bottom - up };
  });
  assert.ok(place.width <= 200, 'the tip stays narrow');
  assert.equal(place.height, 66, 'one line of a title over two of text');
  assert.ok(Math.abs(place.left - mark.right - 10) < 0.1, 'at the right of the badge');
  assert.ok(Math.abs((place.top + place.bottom) / 2 - mark.middle) < 0.6);
  await page.mouse.move(0, 0);
  await tip.waitFor({ state: 'detached' });
  await other.focus();
  await page.keyboard.press('Tab');
  await tip.waitFor();
  await page.keyboard.press('Escape');
  await tip.waitFor({ state: 'detached' });
  await page.close();

  for (const name of THEMES) {
    const themed = await open('helpers', { theme: name });
    await assertStyles(
      `the badge in ${name}`,
      themed.locator('[tabindex="0"]', { hasText: 'Beta' }),
      {
        backgroundColor: await theme(themed, 'Primary.Main'),
        color: await theme(themed, 'Primary.OnMain'),
      }
    );
    await themed.close();
  }
  console.log('helpers: text, rows, state of a place and the beta badge');
};

try {
  await Promise.all([colors('light'), colors('dark'), cards(), cutouts()]);
  await Promise.all([tiles(), infos(), avatars(), scrollTop(), helpers()]);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
