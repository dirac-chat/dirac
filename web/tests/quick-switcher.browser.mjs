// The room search as a host opens it that takes the pick itself, for another
// account than the one on the screen and while the rooms are on their way;
// then how it looks in the light and the dark theme on a computer, a tablet
// and a phone. How it finds rooms and where it goes is `main-view-find`.

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { eventually } from './support/mainView.mjs';
import { decodePng } from './support/png.mjs';
import { assertStyles, box, freeBeside, paintedOn, styles } from './support/seen.mjs';

const browser = await openHarnessBrowser(process.env.QUICK_SWITCHER_TEST_BROWSER ?? 'msedge');
const base = process.env.QUICK_SWITCHER_TEST_URL ?? 'http://127.0.0.1:8099';
const THEMES = ['light', 'dark'];
const errors = [];

/** @typedef {import('playwright-core').Page} Page */

const open = async (
  props = {},
  /** @type {{ query?: string, theme?: string, width?: number, height?: number }} */ setup = {}
) => {
  const { query = '', theme = 'light', width = 1280, height = 800 } = setup;
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/quick-switcher.html?theme=${theme}${query}`);
  await page.waitForFunction(() => window.quickSwitcher);
  await page.evaluate((given) => window.quickSwitcher.show(given), props);
  await page.getByRole('textbox').waitFor();
  return page;
};
const close = async (/** @type {Page} */ page) => {
  assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
  await page.close();
};
const theme = (/** @type {Page} */ page, name, /** @type {any} */ property) =>
  page.evaluate(([role, prop]) => window.quickSwitcher.themeValue(role, prop), [name, property]);
const told = (/** @type {Page} */ page) => page.evaluate(() => window.quickSwitcher.told());
const row = (/** @type {Page} */ page, name) =>
  page.locator('button[data-room-id]').filter({ has: page.getByText(name, { exact: true }) });
const rows = (/** @type {Page} */ page) => page.locator('button[data-room-id]');
/** The dialog itself: what holds the search box and the rows. */
const dialog = (/** @type {Page} */ page) => page.getByRole('textbox').locator('../../..');
/** The dialog slides in as it opens, and is measured once it stands still. */
const slidIn = (/** @type {Page} */ page) =>
  page.evaluate(async () => {
    await Promise.allSettled(document.getAnimations().map((each) => each.finished));
  });

/** A host that takes the pick decides itself when the search closes. */
const picks = async () => {
  const page = await open({ picks: true, header: true, placeholder: 'Where to' });
  assert.equal(await page.getByRole('textbox').getAttribute('placeholder'), 'Where to');
  const [above, field] = [
    await box(page.getByText('What is shared', { exact: true })),
    await box(page.getByRole('textbox')),
  ];
  assert.ok(above.bottom < field.top, 'what the host shows stands above the search');
  await row(page, 'Trail Notes').click();
  await page.getByRole('textbox').fill('*guild');
  await eventually(() => rows(page).count(), 1);
  await page.keyboard.press('Enter');
  assert.deepEqual(await told(page), [
    ['onSelectRoom', '!trail:example.org', false],
    ['onSelectRoom', '!guild:example.org', true],
  ]);
  assert.equal(await page.getByRole('textbox').count(), 1, 'it stays open');
  await page.keyboard.press('Escape');
  await page.getByRole('textbox').waitFor({ state: 'detached' });
  assert.deepEqual((await told(page)).slice(2), [['requestClose']]);
  await close(page);
  console.log('host: it takes the pick, and shows words of its own');
};

/** Back closes it where Back is a button, unless the host is busy with it. */
const back = async () => {
  const touch = { hasTouch: true, isMobile: true, viewport: { width: 900, height: 700 } };
  for (const [history, count] of /** @type {[boolean, number][]} */ ([
    [true, 0],
    [false, 1],
  ])) {
    const context = await browser.newContext(touch);
    const page = await context.newPage();
    await page.goto(`${base}/tests/quick-switcher.html?before`);
    await page.goto(`${base}/tests/quick-switcher.html`);
    await page.waitForFunction(() => window.quickSwitcher);
    const entries = await page.evaluate(() => window.history.length);
    await page.evaluate((given) => window.quickSwitcher.show(given), { history });
    await page.getByRole('textbox').waitFor();
    assert.equal(await page.evaluate(() => window.history.length), history ? entries + 1 : entries);
    if (history) {
      await page.evaluate(() => window.history.back());
      await page.getByRole('textbox').waitFor({ state: 'detached' });
    }
    assert.equal(await page.getByRole('textbox').count(), count);
    await context.close();
  }
  console.log('back: closes the dialog on a touch screen, unless the host says no');
};

/** Another account is searched from what the page has of it already. */
const other = async () => {
  const page = await open({}, { query: '&other=1' });
  await eventually(() => rows(page).count(), 10);
  assert.match(await row(page, 'Garden Club').innerText(), /Garden Club\s+2/);
  assert.match(await row(page, 'Ada Quill').innerText(), /@ada\s+example\.org/);
  assert.match(await row(page, 'Looms').innerText(), /Looms\s+Makers Guild/);
  await page.getByRole('textbox').fill('@');
  await eventually(() => rows(page).count(), 2);
  // For a room in several spaces nothing more is opened there.
  await page.evaluate(() => {
    const { world } = window.quickSwitcher;
    const child = { roomId: '!looms:example.org', via: [], suggested: false, ts: 1 };
    world.setSpaces([
      { roomId: '!guild:example.org', children: [child] },
      { roomId: '!crafts:example.org', children: [child] },
    ]);
  });
  await page.getByRole('textbox').fill('looms');
  await eventually(() => rows(page).count(), 1);
  await page.waitForTimeout(100);
  const opened = () =>
    page.evaluate(() =>
      ['looms', 'guild', 'crafts'].map((id) => window.quickSwitcher.opened(`!${id}:example.org`))
    );
  assert.deepEqual(await opened(), [0, 0, 0]);
  await close(page);

  // For the account on the screen they are, and closed again after.
  const own = await open({});
  await own.evaluate(() => {
    const { world } = window.quickSwitcher;
    const child = { roomId: '!looms:example.org', via: [], suggested: false, ts: 1 };
    world.setSpaces([
      { roomId: '!guild:example.org', children: [child] },
      { roomId: '!crafts:example.org', children: [child] },
    ]);
  });
  const openedOwn = () =>
    own.evaluate(() =>
      ['looms', 'guild', 'crafts', 'attic'].map((id) =>
        window.quickSwitcher.opened(`!${id}:example.org`)
      )
    );
  await eventually(openedOwn, [1, 1, 1, 0], 'the room and its spaces are read');
  await own.getByRole('textbox').fill('attic');
  await eventually(() => rows(own).count(), 1);
  await close(own);
  console.log('accounts: another one is searched without opening anything for it');
};

/** The foot names the key as it is written on the keyboard of the device. */
const keys = async () => {
  for (const [platform, key] of [
    ['Win32', 'Ctrl'],
    ['Linux x86_64', 'Ctrl'],
    ['MacIntel', '⌘'],
    ['iPad', '⌘'],
  ]) {
    const page = await browser.newPage();
    await page.addInitScript((name) => {
      Object.defineProperty(Navigator.prototype, 'platform', { get: () => name });
    }, platform);
    await page.goto(`${base}/tests/quick-switcher.html`);
    await page.waitForFunction(() => window.quickSwitcher);
    await page.evaluate(() => window.quickSwitcher.show({}));
    const foot = page.getByText('Type # for rooms');
    assert.equal(
      (await foot.innerText()).replace(/\s+/g, ' '),
      `Type # for rooms, @ for DMs and * for spaces. Hotkey: ${key} + k`,
      platform
    );
    await page.close();
  }
  console.log('keys: named as on the keyboard of the device');
};

/** Whatever is typed is marked as it is written, also with spaces around the words. */
const marks = async () => {
  const name = 'Tea  Rooms (a+b)*';
  for (const [query, typed] of /** @type {[string, [string, string, string[]][]][]} */ ([
    [
      '',
      [
        ['# n', 'Trail Notes', ['N']],
        ['tea  r', name, ['Tea', 'R']],
        ['(a+b)*', name, ['(a+b)*']],
      ],
    ],
    // The rooms to add to a space, found the same way.
    [
      '&existing=1',
      [
        ['trail ', 'Trail Notes', ['Trail']],
        ['tea  r', name, ['Tea', 'R']],
        ['(a+b)*', name, ['(a+b)*']],
      ],
    ],
  ])) {
    const page = await open({}, { query });
    await page.evaluate(
      (given) => window.quickSwitcher.world.addRoom({ roomId: '!tea:example.org', name: given }),
      name
    );
    const marked = () =>
      rows(page).evaluateAll((found) =>
        found.flatMap((one) =>
          Array.from(one.querySelectorAll('span'))
            .filter((part) => getComputedStyle(part).backgroundColor === 'rgb(255, 255, 0)')
            .map((part) => part.textContent)
        )
      );
    for (const [text, found, expected] of typed) {
      await page.getByRole('textbox').fill(text);
      await eventually(() => rows(page).count(), 1, `one room for "${text}"`);
      assert.ok((await rows(page).textContent()).includes(found), found);
      await eventually(marked, expected, `marked for "${text}"`);
    }
    await close(page);
  }
  console.log('marks: words are marked as they are written, whatever is between them');
};

/** While the rooms are on their way it says so, and never that there are none. */
const late = async () => {
  const page = await open({}, { query: '&late=1' });
  const waiting = page.getByTestId('search-rooms-loading');
  await waiting.waitFor();
  assert.equal(await waiting.getAttribute('aria-busy'), 'true');
  assert.equal(await page.getByText('No Rooms Yet').count(), 0);
  await page.evaluate(() => window.quickSwitcher.arrive());
  await eventually(() => rows(page).count(), 10);
  assert.equal(await waiting.count(), 0);
  await close(page);
  console.log('late: a spinner until the rooms are there');
};

/** While it still searches it does not say that nothing was found, nor that there are no rooms. */
const searching = async () => {
  const page = await open({});
  await eventually(() => rows(page).count(), 10);
  await page.evaluate(() => {
    const said = [];
    Object.assign(window, { said });
    new MutationObserver((changes) =>
      changes.forEach(({ addedNodes }) =>
        addedNodes.forEach((node) => {
          const words = node.textContent?.match(/No Rooms (Yet|Found)|No rooms matched ".*"/g);
          if (words) said.push(...words);
        })
      )
    ).observe(document.body, { childList: true, subtree: true });
  });
  const said = () => page.evaluate(() => /** @type {any} */ (window).said.splice(0));
  for (const query of ['t', 'trail', '#trail', '@ada', 'looms']) {
    await page.getByRole('textbox').fill(query);
    await eventually(() => rows(page).count(), query === 't' ? 4 : 1, query);
    assert.deepEqual(await said(), [], query);
  }
  // The answer that there is none is said once it is there.
  await page.getByRole('textbox').fill('nowhere');
  await page.getByText('No rooms matched "nowhere".', { exact: true }).waitFor();
  assert.deepEqual(await said(), ['No Rooms Found', 'No rooms matched "nowhere"']);
  await close(page);
  console.log('searching: nothing is said before the search is done');
};

/** Rooms found equally well, and spaces, come as the account has them, whatever they are called. */
const order = async () => {
  const page = await open({});
  await page.evaluate(() => {
    const { world } = window.quickSwitcher;
    const child = (roomId) => ({ roomId, via: [], suggested: false, ts: 1 });
    world.addRooms([
      { roomId: '!z:example.org', name: 'Shed 9', isSpace: true },
      { roomId: '!y:example.org', name: 'Shed 1', isDirect: true, dmPartner: '@y:example.org' },
      { roomId: '!x:example.org', name: 'Shed 7' },
      { roomId: '!a:example.org', name: 'Shed 3' },
      { roomId: '!b:example.org', name: 'Annex', isSpace: true },
    ]);
    world.setSpaces([{ roomId: '!b:example.org', children: [child('!guild:example.org')] }]);
  });
  const found = () =>
    rows(page).evaluateAll((all) =>
      all.map((one) => one.textContent.match(/Shed \d|Annex|Makers Guild|Crafts/)?.[0])
    );
  // Rooms before chats before spaces.
  await page.getByRole('textbox').fill('shed');
  await eventually(found, ['Shed 7', 'Shed 3', 'Shed 1', 'Shed 9']);
  await page.getByRole('textbox').fill('*');
  await eventually(found, ['Makers Guild', 'Crafts', 'Shed 9', 'Annex']);
  await close(page);
  console.log('order: rooms, chats and spaces found equally well, and the spaces');
};

/** Rows of an earlier query are not there under a newer one, not for a frame. */
const newer = async () => {
  const page = await open({});
  await eventually(() => rows(page).count(), 10);
  const seen = await page.evaluate(async () => {
    const input = document.querySelector('input');
    const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    set.call(input, 'trail');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const frames = [];
    for (let frame = 0; frame < 10; frame += 1) {
      await new Promise((resolve) => {
        requestAnimationFrame(resolve);
      });
      const names = Array.from(document.querySelectorAll('button[data-room-id]'), (one) =>
        one.getAttribute('data-room-id')
      );
      frames.push(names.join(' '));
    }
    return [...new Set(frames)];
  });
  assert.deepEqual(
    seen.filter((names) => names !== ''),
    ['!trail:example.org']
  );
  await close(page);
  console.log('newer: only rooms found for what is typed are there to pick');
};

/** Where the words stand while nothing is listed, a host's own line, and a larger text size. */
const places = async () => {
  for (const [width, height] of [
    [1280, 800],
    [390, 780],
  ]) {
    const page = await open({}, { width, height });
    const foot = page.getByText('Type # for rooms');
    await slidIn(page);
    await page.getByRole('textbox').fill('Nowhere');
    const why = page.getByText('No rooms matched "nowhere".', { exact: true });
    await why.waitFor();
    const top = (await box(page.getByText('No Rooms Found', { exact: true }))).top;
    const middle = (top + (await box(why)).bottom) / 2;
    // Below 32 px it is in the middle of what is left; the foot has 9 px over its words.
    const from = (await box(page.getByRole('textbox').locator('..'))).bottom + 32;
    const to = width === 390 ? height : (await box(foot)).top - 9;
    assert.ok(Math.abs(middle - (from + to) / 2) <= 1, `${middle} between ${from} and ${to}`);
    await close(page);
  }

  const empty = await open({}, { query: '&late=1' });
  // The spinner goes round without an end: only its place is waited for.
  const across = (one) => (one.left + one.right) / 2;
  await eventually(
    async () => {
      const spinner = await box(empty.getByTestId('search-rooms-loading').locator('svg'));
      return Math.abs(across(spinner) - across(await box(dialog(empty)))) < 1.5;
    },
    true,
    'the spinner is in the middle'
  );
  await empty.close();

  const host = await open({ header: true });
  await slidIn(host);
  const own = await box(host.getByText('What is shared', { exact: true }));
  const field = await box(host.getByRole('textbox').locator('..'));
  assert.equal(field.top - own.bottom, 17, 'a line is between them');
  await close(host);

  const large = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await large.goto(`${base}/tests/quick-switcher.html`);
  await large.waitForFunction(() => window.quickSwitcher);
  await large.evaluate(() => {
    document.documentElement.style.fontSize = '20px';
    window.quickSwitcher.show({});
  });
  await rows(large).first().waitFor();
  await slidIn(large);
  const [first, second] = [await box(rows(large).first()), await box(rows(large).nth(1))];
  const over = await box(large.getByRole('textbox').locator('..'));
  assert.deepEqual([first.top - over.bottom, first.height, second.top - first.bottom], [20, 50, 0]);
  await large.close();

  // The frame of a row with the focus is whole: it lies over the next one.
  const ring = await open({});
  await slidIn(ring);
  await ring.keyboard.press('Tab');
  await rows(ring).nth(3).focus();
  const { left, top, bottom } = await box(rows(ring).nth(3));
  const colorAt = async (y) => {
    const clip = { x: Math.round(left) + 100, y: Math.round(y), width: 1, height: 1 };
    return [...decodePng(await ring.screenshot({ clip })).data.subarray(0, 3)];
  };
  assert.deepEqual(await colorAt(bottom + 1), await colorAt(top - 2), 'below as above');
  assert.notDeepEqual(await colorAt(bottom + 1), await colorAt(bottom + 5));
  await close(ring);
  console.log('places: words, spinner, a host’s own line, a larger text size and the focus');
};

/** The dialog, the search box, the rows and the foot. */
const looks = async () => {
  for (const name of THEMES) {
    const page = await open({}, { theme: name });
    await rows(page).first().waitFor();
    await slidIn(page);
    const on = await theme(page, 'Surface.OnContainer');
    const surface = await theme(page, 'Surface.Container');
    const line = await theme(page, 'Surface.ContainerLine');
    await assertStyles(`the dialog in ${name}`, dialog(page), {
      width: '524px',
      height: '400px',
      backgroundColor: surface,
      color: on,
      borderTopWidth: '1px',
      borderTopColor: line,
      borderTopLeftRadius: '12px',
    });
    assert.match(
      (await styles(dialog(page), 'boxShadow')).boxShadow,
      /^rgba\(0, 0, 0, [\d.]+\) 0px 2px 16px -4px$/
    );
    await eventually(
      async () => {
        const { left, top } = await box(dialog(page));
        return [left, top];
      },
      [378, 200],
      'in the middle of the window'
    );
    const at = await box(dialog(page));

    const input = page.getByRole('textbox');
    const field = input.locator('..');
    const search = await box(field);
    assert.deepEqual(
      [search.left - at.left, search.top - at.top, search.width, search.height],
      [17, 17, 490, 48]
    );
    await assertStyles(`the search box in ${name}`, field, {
      backgroundColor: await theme(page, 'Background.Container'),
      borderTopLeftRadius: '8px',
      paddingLeft: '16px',
      columnGap: '12px',
    });
    await eventually(
      async () => (await styles(field, 'boxShadow')).boxShadow,
      `${await theme(page, 'Other.FocusRing')} 0px 0px 0px 2px inset`,
      'the search box has the focus'
    );
    await assertStyles('what is typed', input, { fontSize: '15px', lineHeight: '22px' });
    assert.equal((await box(field.locator('svg'))).width, 20);
    await page.keyboard.press('Tab');
    assert.equal(
      (await styles(field, 'boxShadow')).boxShadow,
      `${await theme(page, 'Background.ContainerLine')} 0px 0px 0px 1px inset`,
      'without the focus it has a line around it'
    );

    // The marked row and another one.
    const [marked, plain] = [row(page, 'Harbor Plans'), row(page, 'Trail Notes')];
    const [first, second] = [await box(marked), await box(rows(page).nth(1))];
    assert.deepEqual(
      [first.left - at.left, first.top - search.bottom, first.width, first.height],
      [17, 16, 498 - (await freeBeside(marked)), 40]
    );
    assert.equal(second.top, first.bottom, 'no space between rows');
    await page.getByRole('textbox').focus();
    const shape = { borderTopLeftRadius: '8px', columnGap: '8px', cursor: 'pointer' };
    await assertStyles(`the marked row in ${name}`, marked, {
      ...shape,
      backgroundColor: await theme(page, 'Primary.ContainerActive'),
      color: await theme(page, 'Secondary.OnContainer'),
    });
    await assertStyles(`a row in ${name}`, plain, {
      ...shape,
      backgroundColor: surface,
      color: on,
    });
    await assertStyles('its name', plain.getByText('Trail Notes'), {
      fontSize: '15px',
      lineHeight: '22px',
      fontWeight: '400',
      textOverflow: 'ellipsis',
    });
    await plain.hover();
    await assertStyles(`a row pointed at in ${name}`, plain, {
      backgroundColor: await theme(page, 'Surface.ContainerHover'),
    });
    await marked.hover();
    await assertStyles(`the marked row pointed at in ${name}`, marked, {
      backgroundColor: await theme(page, 'Primary.ContainerHover'),
    });
    await page.keyboard.press('Shift');
    await plain.focus();
    await assertStyles('a row with the focus', plain, {
      outlineWidth: '3px',
      outlineColor: await theme(page, 'Other.FocusRing'),
      backgroundColor: await theme(page, 'Surface.ContainerHover'),
    });

    // What stands beside a name: the user, the server or space, the count.
    const chat = row(page, 'Ada Quill');
    const small = { fontSize: '12px', lineHeight: '18px', opacity: '0.75' };
    await assertStyles('the user of a chat', chat.getByText('@ada'), small);
    const server = chat.getByText('example.org');
    await assertStyles('its server', server.locator('..'), small);
    assert.equal((await styles(server, 'fontWeight')).fontWeight, '500');
    await assertStyles('the space of a space', row(page, 'Kilns').getByText('— Crafts'), small);
    const [picture, icon] = [
      await box(chat.locator('> *').first()),
      await box(marked.locator('svg').first()),
    ];
    assert.deepEqual([picture.width, picture.height, icon.width], [24, 24, 18]);
    const counts = (name_) => row(page, name_).getByTestId('unread-badge');
    await assertStyles(`a count in ${name}`, counts('Garden Club'), {
      height: '16px',
      minWidth: '16px',
      backgroundColor: await theme(page, 'Secondary.Main'),
      color: await theme(page, 'Secondary.OnMain'),
    });
    await assertStyles(`a count with a mention in ${name}`, counts('Ledger'), {
      backgroundColor: await theme(page, 'dirac.MentionCount'),
      color: await theme(page, 'dirac.OnMentionCount'),
    });

    // The foot.
    const foot = page.getByText('Type # for rooms');
    await assertStyles('the foot', foot, small);
    assert.equal(at.bottom - (await box(foot)).bottom, 9);

    // What matches, and nothing found.
    await page.getByRole('textbox').fill('trail');
    await eventually(() => rows(page).count(), 1);
    await assertStyles('what matches', rows(page).getByText('Trail', { exact: true }), {
      backgroundColor: 'rgb(255, 255, 0)',
      color: 'rgb(0, 0, 0)',
    });
    await page.getByRole('textbox').fill('nowhere');
    const nothing = page.getByText('No Rooms Found', { exact: true });
    await assertStyles('nothing found', nothing, {
      fontSize: '14px',
      lineHeight: '18px',
      fontWeight: '600',
      textAlign: 'center',
    });
    const why = page.getByText('No rooms matched "nowhere".');
    await assertStyles('why', why, { fontSize: '12px', lineHeight: '18px' });
    assert.equal((await box(why)).top - (await box(nothing)).bottom, 4);
    assert.equal((await box(dialog(page))).height, 400, 'it keeps its height');
    await close(page);
  }
  console.log('looks: the dialog, the search box, the rows and the foot in both themes');
};

/** Its size on every window. */
const sizes = async () => {
  for (const [
    width,
    height,
    props,
    expected,
  ] of /** @type {[number, number, object, number[]][]} */ ([
    [1280, 800, { maxHeight: 600 }, [378, 100, 524, 600]],
    [1280, 300, {}, [378, 15, 524, 270]],
    [820, 1180, {}, [148, 390, 524, 400]],
    [390, 780, {}, [0, 0, 390, 780]],
  ])) {
    const page = await open(props, { width, height });
    const seen = async () => {
      const phone = page.locator('[data-mobile-fullscreen]');
      const {
        left,
        top,
        width: wide,
        height: high,
      } = await box((await phone.count()) > 0 ? phone : dialog(page));
      return [left, top, wide, high].map(Math.round);
    };
    await eventually(seen, expected, `in a window of ${width} x ${height}`);
    await close(page);
  }
  const page = await open({}, { width: 390, height: 780, theme: 'dark' });
  const title = page.getByText('Find Rooms', { exact: true }).last();
  await rows(page).first().waitFor();
  await slidIn(page);
  const still = page.locator('[data-mobile-fullscreen]');
  await eventually(async () => (await box(still)).top, 0, 'it has slid in');
  await assertStyles('its title on a phone', title, {
    fontSize: '20px',
    lineHeight: '26px',
    fontWeight: '600',
  });
  const [head, field, first] = [
    await box(title),
    await box(page.getByRole('textbox').locator('..')),
    await box(rows(page).first()),
  ];
  assert.deepEqual([head.left, field.left, field.top, field.width], [16, 16, 70, 358]);
  assert.deepEqual([first.left, first.top - field.bottom, first.height], [16, 16, 40]);
  assert.equal(await page.getByText('Type # for rooms').count(), 0);
  assert.equal(await paintedOn(title), await theme(page, 'Surface.Container'));
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('textbox').waitFor({ state: 'detached' });
  assert.deepEqual(await told(page), [['requestClose']]);
  await close(page);
  console.log('sizes: on a computer, a tablet and a phone');
};

try {
  await picks();
  await back();
  await other();
  await late();
  await marks();
  await searching();
  await order();
  await newer();
  await places();
  await keys();
  await looks();
  await sizes();
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
