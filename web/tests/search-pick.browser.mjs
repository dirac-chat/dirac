// The boxes of the message search's filters, in the whole client on the mock
// backend: beside the search bar's menu, below the chips of the filters, and
// as sheets on a phone. Whom and what they list and in which order, the keys,
// and when what is ticked counts. See the README.

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const base = process.env.WHOLE_APP_TEST_URL ?? 'http://127.0.0.1:8099';
const engine = process.env.WHOLE_APP_TEST_BROWSER ?? 'msedge';
const browser = await openHarnessBrowser(engine);
const phone = {
  viewport: { width: 412, height: 915 },
  hasTouch: true,
  // Firefox has no such windows; its phone is only narrow.
  ...(engine === 'firefox' ? {} : { isMobile: true }),
};
const narrow = { viewport: { width: 900, height: 700 } };
const desktop = { viewport: { width: 1300, height: 900 } };

const HERE = '!here:example.org';
const ELSEWHERE = '!elsewhere:example.org';
const ME = '@me:example.org';
const ALICE = '@alice:example.org';
const BOB = '@bob:example.org';
const CAROL = '@carol:other.example';
const ADA = '@nightowl:sky.example';
const OTHER_ADA = '@ada:example.org';
const GONE = '@dora:example.org';

const errors = [];
const contexts = new Map();
let page;

const failed = [];
let checks = 0;
/** Words of a check's name, to run only that one while working on it. */
const [, , only] = process.argv;
const check = async (name, body) => {
  if (only && !name.includes(only)) return;
  checks += 1;
  try {
    await body();
  } catch (error) {
    failed.push(name);
    console.log(`FAIL ${name}\n  ${error.message.split('\n').slice(0, 14).join('\n  ')}`);
  }
};
const until = async (ask, holds, what) => {
  const deadline = Date.now() + 5000;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const got = await ask();
    if (holds(got)) return got;
    if (Date.now() > deadline) assert.fail(`${what}: ${JSON.stringify(got)}`);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForTimeout(25);
  }
};
const becomes = (ask, wanted, what) =>
  until(ask, (got) => JSON.stringify(got) === JSON.stringify(wanted), what);
/** Nothing more comes, what a late answer would still change. */
const settled = () => page.waitForTimeout(400);

const open = async (
  address,
  view,
  { held = false, part = /** @type {any} */ (undefined) } = {}
) => {
  await page?.close();
  // One context for each window: it keeps the client's files between checks.
  if (!contexts.has(view)) contexts.set(view, await browser.newContext(view));
  page = await contexts.get(view).newPage();
  page.setDefaultTimeout(6000);
  page.setDefaultNavigationTimeout(30_000);
  page.on('pageerror', (error) => errors.push(error.message));
  // What the search suggests is known before the page that asks for it opens.
  await page.goto(`${base}/tests/whole-app.html#/home/`);
  await page.waitForFunction(() => window.wholeApp, undefined, { timeout: 30_000 });
  await page.evaluate(
    ({ ids, hold, first }) => {
      const app = window.wholeApp;
      const [ALICE_ID, CAROL_ID, ADA_ID, OTHER_ID, GONE_ID] = ids;
      app.member({ userId: GONE_ID, displayName: 'Dora', membership: 'left' });
      const lately = [
        { userId: CAROL_ID, displayName: 'Carol' },
        { userId: ADA_ID, displayName: 'Ada' },
        { userId: GONE_ID, displayName: 'Dora' },
        { userId: ALICE_ID, displayName: 'Alice' },
        { userId: OTHER_ID, displayName: 'Ada' },
      ];
      app.suggest('senders', ...lately);
      app.suggest('mentioned', lately[1], lately[0]);
      app.suggest('reactionSenders', lately[3]);
      app.suggest('domains', { userId: 'example.org' }, { userId: 'news.example.com' });
      app.reactedWith('\u{1F389}', '\u{1F44D}');
      if (hold) app.holdSuggestions(first);
    },
    { ids: [ALICE, CAROL, ADA, OTHER_ADA, GONE], hold: held, first: part }
  );
  await page.evaluate((to) => {
    window.location.hash = `#${to}`;
  }, address);
};

const box = () => page.getByTestId('search-pick');
const menu = () => page.getByTestId('header-search-filters');
const field = () => box().locator('input');
const row = (key) => box().locator(`[data-pick-row="${key}"]`);
const rows = () =>
  box()
    .locator('[data-pick-row]')
    .evaluateAll((all) => all.map((one) => one.getAttribute('data-pick-row')));
const chosen = () =>
  box()
    .locator('[data-pick-row][aria-checked="true"]')
    .evaluateAll((all) => all.map((one) => one.getAttribute('data-pick-row')));
const headings = () => box().locator('h3').allTextContents();
const press = (key) => page.keyboard.press(key);
const type = (words) => page.keyboard.type(words);
const focused = () =>
  page.evaluate(() => {
    const at = document.activeElement;
    if (!at) return '';
    return at.getAttribute('data-pick-row') ?? at.getAttribute('aria-label') ?? at.textContent;
  });
const inAddress = (key) =>
  page.evaluate(
    (name) => new URLSearchParams(window.location.hash.split('?')[1] ?? '').get(name),
    key
  );
const callsOf = (method) =>
  page.evaluate(
    (name) => window.mockBackend.calls().filter((call) => call.method === name).length,
    method
  );

const HERE_PAGE = `/home/${encodeURIComponent(HERE)}/`;
const menuRow = (name) => menu().getByRole('button', { name });
/** The menu has got ready what its boxes list, by the time one is opened. */
const gotReady = async (choose) => {
  const before = await callsOf('search.suggest');
  await choose();
  await until(
    () => callsOf('search.suggest'),
    (count) => count >= before + 4,
    'the boxes are got ready'
  );
};
/** The search bar's menu, over this room or over all of them. */
const openMenu = async (view = desktop, options = {}) => {
  await open(HERE_PAGE, view, options);
  await page.getByRole('textbox', { name: 'Search messages' }).click();
  await menu().waitFor();
  await gotReady(() => menuRow('All of Home').click());
};
/** Waits until the box of that name has the keyboard: a key pressed before goes elsewhere. */
const boxHasKeyboard = (name) =>
  until(
    () =>
      page.evaluate(
        (label) =>
          document.activeElement
            ?.closest('[data-testid="search-pick"]')
            ?.getAttribute('aria-label')
            ?.startsWith(label),
        typeof name === 'string' ? name : ''
      ),
    Boolean,
    'the box has the keyboard'
  );
/** Opens the box of a row, and waits until a key pressed goes to it. */
const openBox = async (name) => {
  await menuRow(name).click();
  await boxHasKeyboard(name);
};
/** How many filters stand in the search bar, those folded into "+N" too. */
const inBar = () =>
  page.getByTestId('header-search-bar').evaluate((bar) =>
    [...bar.querySelectorAll('button')].reduce((sum, one) => {
      const label = one.getAttribute('aria-label') ?? '';
      if (label.startsWith('Remove ')) return sum + 1;
      return sum + (/^(1 more filter|\d+ more filters)$/.test(label) ? parseInt(label, 10) : 0);
    }, 0)
  );

// ---- Beside the menu ----

const besideMenu = (view, name) =>
  check(`a box stands beside the menu, level with its row (${name})`, async () => {
    await openMenu(view);
    const { height } = view.viewport;
    for (const label of [
      'From a person',
      'Has a picture, file, link…',
      'In rooms',
      'Before a date',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await openBox(label);
      // eslint-disable-next-line no-await-in-loop
      const [at, beside, of] = await Promise.all([
        box().boundingBox(),
        menu().boundingBox(),
        menuRow(label).boundingBox(),
      ]);
      assert.equal(Math.round(beside.x - (at.x + at.width)), 6, `${label}: 6 px to the left`);
      assert.equal(Math.round(at.width), 320);
      assert.ok(at.height <= 460, `${label}: ${at.height} high`);
      assert.ok(at.y + at.height <= height, `${label}: ends in the window`);
      assert.ok(at.y >= beside.y - 1, `${label}: not above the menu`);
      const room = height - 12 - 460;
      if (of.y <= room) assert.ok(Math.abs(at.y - of.y) <= 1, `${label}: ${at.y}, ${of.y}`);
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await menuRow(label).getAttribute('aria-expanded'), 'true');
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await box().count(), 1, 'one box at a time');
    }
  });
await besideMenu(desktop, 'high');
await besideMenu({ viewport: { width: 1300, height: 600 } }, 'low');

await check('people: oneself, those active lately, then the room; nobody moves', async () => {
  await openMenu();
  await openBox('From a person');
  const all = [ME, CAROL, ADA, GONE, ALICE, OTHER_ADA, BOB];
  await becomes(rows, all, 'the order');
  await becomes(headings, ['Recently active', 'Also in Harbor'], 'the headings');
  assert.match(await row(ME).textContent(), /You$/);
  assert.match(await row(CAROL).textContent(), /Carol@carol:other\.example/);
  assert.doesNotMatch(await row(GONE).textContent(), /Left$/, 'not over several rooms');
  // Who is new goes to the end, and a tick moves nothing.
  await page.evaluate(() =>
    window.wholeApp.member({ userId: '@abel:example.org', displayName: 'Abel' })
  );
  await row(ALICE).click();
  const more = [...all, '@abel:example.org'];
  await becomes(rows, more, 'the new one last');
  await becomes(chosen, [ALICE], 'the ticks');
  await settled();
  assert.deepEqual(await rows(), more);
});

await check('the people of the room are there at once, before the backend answers', async () => {
  await openMenu(desktop, { held: true });
  // Every list the box shows, from its first frame on.
  await page.evaluate(() => {
    /** @type {string[]} */
    const lists = [];
    Object.assign(window, { pickLists: lists });
    const look = () => {
      const place = document.querySelector('[data-testid="search-pick"]');
      if (place) {
        const list = [...place.querySelectorAll('[data-pick-row], h3')]
          .map((one) => one.getAttribute('data-pick-row') ?? one.textContent)
          .join(' ');
        if (lists.at(-1) !== list) lists.push(list);
      }
      requestAnimationFrame(look);
    };
    look();
  });
  await openBox('From a person');
  const room = [ME, ALICE, BOB, CAROL];
  await becomes(rows, room, 'the room by name');
  await settled();
  assert.deepEqual(await rows(), room, 'the backend has not answered');
  assert.deepEqual(
    await page.evaluate(() => Reflect.get(window, 'pickLists')),
    [[ME, 'In Harbor', ALICE, BOB, CAROL].join(' ')],
    'from the first frame'
  );
  assert.equal(await box().getByRole('status', { name: 'Loading' }).count(), 0);
  const places = () =>
    box()
      .locator('[data-pick-row]')
      .evaluateAll((all) => all.slice(0, 4).map((one) => one.getBoundingClientRect().top));
  const before = await places();
  await page.evaluate(() => window.wholeApp.releaseSuggestions());
  await becomes(rows, [...room, ADA, GONE, OTHER_ADA], 'the others below');
  await becomes(headings, ['In Harbor', 'Recently active'], 'the headings');
  assert.deepEqual(await places(), before, 'nobody moved');
});

await check('people come in parts, and each adds to those there', async () => {
  const part = [
    { userId: ADA, displayName: 'Ada' },
    { userId: '@early:example.org', displayName: 'Early' },
  ];
  await openMenu(desktop, { held: true, part });
  await openBox('From a person');
  // The room stands in sight below them, and stays there.
  const first = [ME, ADA, '@early:example.org', ALICE, BOB, CAROL];
  await becomes(rows, first, 'those known so far');
  await settled();
  assert.deepEqual(await rows(), first);
  // Words are not answered with "nobody" while more is read.
  await type('dora');
  await settled();
  assert.equal(await box().getByText('Nobody found').count(), 0);
  await press('Escape');
  await page.evaluate(() => window.wholeApp.releaseSuggestions());
  await row(GONE).waitFor();
  await settled();
  // Carol and Alice stand with the room already.
  assert.deepEqual(await rows(), [...first, GONE, OTHER_ADA]);
  await becomes(
    headings,
    ['Recently active', 'Also in Harbor', 'Also active recently'],
    'the headings'
  );
});

await check(
  'the menu gets one part of each list ready, and nothing for a search typed at once',
  async () => {
    await openMenu(desktop, { held: true, part: [{ userId: CAROL, displayName: 'Carol' }] });
    const kinds = () =>
      page.evaluate(() =>
        window.mockBackend
          .calls()
          .filter((call) => call.method === 'search.suggest')
          .map((call) => /** @type {any} */ (call.params))
          .filter((params) => params.kind === 'senders' && params.rooms.length > 1)
          .map((params) => params.ahead)
      );
    await page.waitForTimeout(1500);
    assert.deepEqual(await kinds(), [true], 'once, however long the menu is open');
    await openBox('From a person');
    await until(kinds, (asked) => asked.length > 1, 'the open box asks for the others');
    assert.equal((await kinds()).at(-1), false);

    // Done before the menu has rested, as far as this machine is that quick.
    let quick = false;
    for (let tries = 0; !quick && tries < 5; tries += 1) {
      /* eslint-disable no-await-in-loop */
      await open(HERE_PAGE, desktop);
      const bar = page.getByRole('textbox', { name: 'Search messages' });
      await bar.waitFor();
      const from = Date.now();
      await bar.click();
      await bar.fill('lantern');
      await press('Enter');
      await menu().waitFor({ state: 'detached' });
      quick = Date.now() - from < 200;
      await settled();
      if (quick) assert.equal(await callsOf('search.suggest'), 0, 'the search goes first');
      /* eslint-enable no-await-in-loop */
    }
    if (!quick) console.log('  (too slow here to type a search before the menu asks)');
  }
);

await check('a list that shows stays while other rooms are asked about', async () => {
  await openMenu();
  await openBox('From a person');
  await row(ADA).waitFor();
  const before = await rows();
  const asked = await callsOf('search.suggest');
  await page.evaluate(() => {
    window.wholeApp.holdSuggestions();
    window.wholeApp.joined('!quay:example.org', 'Quay');
  });
  await until(
    () => callsOf('search.suggest'),
    (count) => count > asked,
    'the new room is asked about'
  );
  assert.deepEqual(await rows(), before);
  await settled();
  assert.deepEqual(await rows(), before);
  await page.evaluate(() => {
    window.wholeApp.suggest(
      'senders',
      { userId: '@quinn:example.org', displayName: 'Quinn' },
      { userId: '@carol:other.example', displayName: 'Carol' }
    );
    window.wholeApp.releaseSuggestions();
  });
  await row('@quinn:example.org').waitFor();
  const lately = box()
    .getByRole('group', { name: /^(Recently active|Also active recently)$/ })
    .locator('[data-pick-row]');
  assert.equal(await lately.last().getAttribute('data-pick-row'), '@quinn:example.org');
  assert.deepEqual((await rows()).slice(0, 6), before.slice(0, 6), 'nobody moves');
});

await check('someone found by name or address; the words go, the pick joins the top', async () => {
  await openMenu();
  await openBox('From a person');
  await row(ME).waitFor();
  await type('ada');
  await becomes(rows, [ADA, OTHER_ADA], 'by name, and the address of the other');
  await press('Enter');
  await becomes(async () => (await rows())[0], ADA, 'on top, with all the others again');
  await becomes(() => field().inputValue(), '', 'the words go');
  await becomes(chosen, [ADA], 'the ticks');
  // Enter never takes a tick away.
  await type('nightowl');
  await becomes(rows, [ADA], 'by its address');
  await press('Enter');
  await becomes(() => field().inputValue(), '', 'only the words go');
  await becomes(chosen, [ADA], 'the ticks');
  await type('nobody at all');
  await box().getByText('Nobody found').waitFor();
  await press('Escape');
  await type('@new:far.example');
  await becomes(headings, ['This address'], 'a whole address');
  await press('Enter');
  await becomes(chosen, [ADA, '@new:far.example'], 'both on top');
  assert.equal((await rows())[1], '@new:far.example');
});

await check('the keys go through the rows, and each Escape closes one thing', async () => {
  await openMenu();
  await openBox('From a person');
  await row(ME).waitFor();
  await becomes(focused, 'From a person', 'the field has the keyboard');
  await press('ArrowDown');
  await becomes(focused, ME, 'down to the first row');
  await press('ArrowDown');
  await becomes(focused, CAROL, 'and the second');
  await press('Space');
  await becomes(chosen, [CAROL], 'Space ticks');
  await press('Enter');
  await becomes(chosen, [], 'Enter takes the tick away');
  await press('ArrowUp');
  await press('ArrowUp');
  await becomes(focused, 'From a person', 'the keyboard');
  await press('ArrowDown');
  await press('b');
  await becomes(rows, [BOB], 'a letter goes on in the field');
  await press('Escape');
  await becomes(() => field().inputValue(), '', 'the words go');
  assert.equal(await box().count(), 1);
  await press('Escape');
  await box().waitFor({ state: 'detached' });
  await menu().waitFor();
  assert.match(await focused(), /^From a person/, 'the row has the keyboard again');
  await press('Escape');
  await menu().waitFor({ state: 'detached' });
  // The empty field's Enter closes as well.
  await press('ArrowDown');
  await menu().waitFor();
  await openBox('From a person');
  await press('Enter');
  await box().waitFor({ state: 'detached' });
  await menu().waitFor();
});

await check('Escape in the search bar closes the box and leaves the menu', async () => {
  await openMenu();
  await openBox('Has a picture, file, link…');
  await row('image').waitFor();
  await page.getByRole('textbox', { name: 'Search messages' }).focus();
  await press('Escape');
  await box().waitFor({ state: 'detached' });
  await settled();
  assert.equal(await menu().count(), 1, 'the menu stays');
  await press('Escape');
  await menu().waitFor({ state: 'detached' });
});

await check('the window of all filters takes the place of the menu', async () => {
  await openMenu();
  await openBox('From a person');
  await row(ALICE).click();
  await press('Escape');
  await box().waitFor({ state: 'detached' });
  await menuRow('All filters…').click();
  const filtersWindow = page.getByTestId('side-search-filters');
  await filtersWindow.getByRole('button', { name: 'Remove Alice' }).waitFor();
  await settled();
  assert.equal(await menu().count(), 0, 'the menu is gone');
  // Its boxes close one by one as well.
  await filtersWindow.getByRole('button', { name: 'From a person', exact: true }).click();
  await row(ALICE).waitFor();
  await boxHasKeyboard('From a person');
  await press('Escape');
  await box().waitFor({ state: 'detached' });
  await settled();
  assert.equal(await filtersWindow.count(), 1, 'the window stays');
  await press('Escape');
  await filtersWindow.waitFor({ state: 'detached' });
});

await check('the number counts along; ticks count once the box closes', async () => {
  await openMenu();
  await openBox('From a person');
  await row(CAROL).click();
  await row(ALICE).click();
  await becomes(focused, 'From a person', 'the mouse leaves the keyboard in the field');
  await becomes(
    () => menuRow('From a person').textContent(),
    'From a person2',
    'the number in the row'
  );
  assert.equal(await inBar(), 0, 'nothing is chosen yet');
  // Another row's box: one click closes the first and opens the second.
  await openBox('Links to a site');
  await becomes(inBar, 2, 'both people count');
  await becomes(rows, ['example.org', 'news.example.com'], 'the sites');
  await row('example.org').click();
  // The menu goes, and the box with it.
  await page.mouse.click(300, 500);
  await box().waitFor({ state: 'detached' });
  await becomes(inBar, 3, 'the site counts too');
  await page.getByRole('textbox', { name: 'Search messages' }).click();
  await openBox('From a person');
  await becomes(async () => (await rows()).slice(0, 3), [CAROL, ALICE, ME], 'on top when opened');
  await row(ALICE).click();
  assert.equal((await rows())[1], ALICE, 'and there until it closes');
  await press('Escape');
  await becomes(inBar, 2, 'one went');
});

await check('of one room: who left it says so; of mentions: not oneself', async () => {
  await openMenu();
  await page.evaluate(
    (userId) =>
      window.wholeApp.accountData('m.ignored_user_list', { ignored_users: { [userId]: {} } }),
    BOB
  );
  await menuRow('This room, #Harbor').click();
  await openBox('From a person');
  await row(GONE).waitFor();
  assert.match(await row(GONE).textContent(), /Left$/);
  assert.match(await row(BOB).textContent(), /Blocked$/);
  assert.doesNotMatch(await row(ALICE).textContent(), /Left$/);
  await openBox('Mentions a person');
  await becomes(async () => (await rows()).slice(0, 2), [ADA, CAROL], 'who was mentioned lately');
  assert.ok((await rows()).includes(ME), 'in the room as anyone');
  assert.match(await row(ME).textContent(), /You$/);
});

await check('what cannot be read is said above the list, which stays', async () => {
  const refuse = () =>
    page.evaluate(() =>
      window.wholeApp.answer('search.suggest', { error: { code: 'internal', message: 'no' } })
    );
  // Known before: it all stays.
  await openMenu();
  await refuse();
  await openBox('From a person');
  await box().getByText('Some people may be missing.').waitFor();
  assert.deepEqual(await rows(), [ME, CAROL, ADA, GONE, ALICE, OTHER_ADA, BOB]);
  // Never answered: the people of the room are there.
  await open(HERE_PAGE, desktop);
  await refuse();
  await page.getByRole('textbox', { name: 'Search messages' }).click();
  await menu().waitFor();
  await menuRow('All of Home').click();
  await openBox('From a person');
  await box().getByText('Some people may be missing.').waitFor();
  await becomes(rows, [ME, ALICE, BOB, CAROL], 'the room by name');
  await openBox('Links to a site');
  await box().getByText('Some sites may be missing.').waitFor();
  await page.evaluate(() => {
    window.wholeApp.answer('search.suggest');
    window.wholeApp.suggest('domains');
  });
  await press('Escape');
  await box().waitFor({ state: 'detached' });
  await openBox('Links to a site');
  await box().getByText('No links yet').waitFor();
});

await check('sites: a whole one typed can be chosen, below those it begins', async () => {
  await openMenu();
  await openBox('Links to a site');
  await row('example.org').waitFor();
  await type('news.example.co');
  await becomes(rows, ['news.example.com', 'news.example.co'], 'the known one first');
  await becomes(headings, ['This address'], 'the headings');
  await press('Escape');
  await type('nowhere');
  await box().getByText('No site found').waitFor();
  await press('Escape');
  await type('far.example');
  await becomes(rows, ['far.example'], 'the one typed');
  await press('Enter');
  await press('Enter');
  await box().waitFor({ state: 'detached' });
  await becomes(inBar, 1, 'it is chosen');
});

await check('kinds: pictures first, with ticks', async () => {
  await openMenu();
  await openBox('Has a picture, file, link…');
  await becomes(
    () => box().getByRole('checkbox').allTextContents(),
    ['Picture', 'Video', 'Audio', 'File', 'Link', 'Poll', 'Sticker', 'Location'],
    'the kinds'
  );
  assert.equal(await field().count(), 0);
  await becomes(focused, 'image', 'the first row has the keyboard');
  await press('Enter');
  await row('url').click();
  await press('Escape');
  await becomes(inBar, 2, 'both');
  await openBox('Has a picture, file, link…');
  await becomes(chosen, ['image', 'url'], 'ticked when it opens again');
});

await check('rooms: by their latest message, found by address', async () => {
  await openMenu();
  await openBox('In rooms');
  await becomes(rows, [HERE, ELSEWHERE], 'the open room first');
  await type('#light');
  await becomes(rows, [ELSEWHERE], 'by its address');
  await press('Enter');
  await press('Escape');
  await box().waitFor({ state: 'detached' });
  await openBox('From a person');
  await row(ME).waitFor();
  const asked = await page.evaluate(() =>
    window.mockBackend.calls().filter((call) => call.method === 'search.suggest')
  );
  assert.deepEqual(asked.at(-1).params.rooms, [ELSEWHERE], 'its people are suggested');
});

await check('reactions: emoji and by whom, added as one filter', async () => {
  await openMenu();
  await openBox('Reactions');
  const emoji = box().getByLabel('Emoji', { exact: true });
  const by = box().getByLabel('By', { exact: true });
  const add = box().getByRole('button', { name: 'Add', exact: true });
  assert.equal(await emoji.getAttribute('placeholder'), 'Any emoji');
  assert.equal(await by.getAttribute('placeholder'), 'By anyone');
  assert.ok(await add.isDisabled());
  await becomes(headings, ['Recent emoji'], 'those used most');
  await becomes(rows, ['u:\u{1F389}', 'u:\u{1F44D}'], 'in their order');
  await row('u:\u{1F389}').click();
  await type('rocket');
  await row('u:\u{1F680}').waitFor();
  await press('Enter');
  assert.equal(await emoji.getAttribute('placeholder'), 'or another');
  assert.equal(
    await box()
      .getByRole('button', { name: /^Remove :/ })
      .count(),
    2
  );
  await press('Backspace');
  await becomes(
    () =>
      box()
        .getByRole('button', { name: /^Remove :/ })
        .count(),
    1,
    'Backspace takes out the last'
  );
  await by.click();
  await becomes(async () => (await rows()).slice(0, 2), [ME, ALICE], 'the people');
  await row(ALICE).click();
  await row(BOB).click();
  await becomes(chosen, [BOB], 'one at most');
  await add.click();
  await box().waitFor({ state: 'detached' });
  await menu().waitFor();
  await becomes(() => menuRow('Reactions').textContent(), 'Reactions1', 'one filter');
  // The same once more stays one, and closing without "Add" adds none.
  await openBox('Reactions');
  await row('u:\u{1F389}').click();
  await by.click();
  await row(BOB).click();
  await add.click();
  await box().waitFor({ state: 'detached' });
  await openBox('Reactions');
  await row('u:\u{1F44D}').click();
  await press('Escape');
  await box().waitFor({ state: 'detached' });
  await settled();
  assert.equal(await menuRow('Reactions').textContent(), 'Reactions1');
});

await check('dates: within each other, saved by Enter, cleared where one is set', async () => {
  await openMenu();
  await openBox('After a date');
  const save = box().getByRole('button', { name: 'Save' });
  const clear = box().getByRole('button', { name: 'Clear' });
  assert.ok(await save.isDisabled());
  assert.equal(await clear.count(), 0);
  await field().fill('2026-03-04T05:06');
  await field().press('Enter');
  await box().waitFor({ state: 'detached' });
  await menuRow(/^After \S/).waitFor();
  await openBox('Before a date');
  await field().fill('2026-03-01T00:00');
  assert.ok(await save.isDisabled(), 'not before the first');
  await press('Escape');
  await box().waitFor({ state: 'detached' });
  await openBox(/^After \S/);
  assert.equal(await field().inputValue(), '2026-03-04T05:06');
  await clear.click();
  await menuRow('After a date').waitFor();
});

await check('no server is asked for whom a box lists', async () => {
  await openMenu();
  const before = await callsOf('raw.request');
  const asked = () =>
    page.evaluate(() => [...new Set(window.mockBackend.calls().map((call) => call.method))]);
  const known = await asked();
  await openBox('From a person');
  await row(ADA).waitFor();
  await type('ada');
  await settled();
  assert.equal(await callsOf('raw.request'), before);
  assert.deepEqual(
    (await asked()).filter((method) => !known.includes(method) && !method.startsWith('search.')),
    []
  );
});

// ---- The filters that are on ----

const list = (value) => encodeURIComponent(value.join(','));
const onRow = (view, name, address, controls) =>
  check(`what is on stands before the chip of its kind (${name})`, async () => {
    await open(
      `${address}senders=${list([ADA, CAROL])}&has=${list(['image'])}&rooms=${list([ELSEWHERE])}`,
      view
    );
    await page.getByTestId(controls).waitFor();
    await page.getByRole('button', { name: /^Filters/ }).click();
    const names = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('button')]
          .map((one) => one.getAttribute('aria-label') ?? one.textContent)
          .filter((text) => /^Remove|person$|^In rooms$|^Has a|^Links to/.test(text ?? ''))
      );
    const shown = (all) => all.slice(all.indexOf(`Remove Ada (${ADA})`));
    await until(
      async () => shown(await names()),
      (got) =>
        JSON.stringify(got) ===
        JSON.stringify([
          // Another one is called Ada too.
          `Remove Ada (${ADA})`,
          'Remove Carol',
          'From a person',
          'Mentions a person',
          'Remove Picture',
          'Has a picture, file, link…',
          'Links to a site',
          'Remove Lighthouse',
          'In rooms',
        ]),
      'in the order of the menu, by name'
    );
    const chip = page.getByRole('button', { name: `Remove Ada (${ADA})` });
    assert.equal(await chip.getAttribute('title'), ADA);
    assert.equal(Math.round((await chip.boundingBox()).height), view === phone ? 32 : 24);
    await chip.click();
    await becomes(() => inAddress('senders'), CAROL, 'a click takes it off');
  });
await onRow(phone, 'phone', '/home/search/?', 'search-page-controls');
await onRow(narrow, 'narrow', '/home/search/?', 'search-page-controls');
await onRow(desktop, 'desktop', `${HERE_PAGE}?search=1&mode=all&term=x&`, 'side-search-controls');

const belowChip = (view, name) =>
  check(`from a chip the box stands at the chip, inside the window (${name})`, async () => {
    await open('/home/search/', view);
    await page.getByTestId('search-page-filters').waitFor();
    for (const label of ['From a person', 'In rooms', 'Before a date']) {
      const chip = page.getByRole('button', { name: label, exact: true });
      // eslint-disable-next-line no-await-in-loop
      await chip.click();
      // eslint-disable-next-line no-await-in-loop
      const [at, from] = await Promise.all([box().boundingBox(), chip.boundingBox()]);
      const gap = at.y > from.y ? at.y - (from.y + from.height) : from.y - (at.y + at.height);
      assert.equal(Math.round(gap), 6, label);
      const { width, height } = view.viewport;
      assert.ok(at.x >= 0 && at.x + at.width <= width, `${label}: ${at.x}`);
      assert.ok(at.y >= 0 && at.y + at.height <= height, `${label}: ${at.y}`);
      if (from.x + 320 <= width - 12) assert.ok(Math.abs(at.x - from.x) <= 1, 'left edges in line');
      // The box takes the key once it has the focus.
      // eslint-disable-next-line no-await-in-loop
      await page.waitForFunction(
        () => !!document.activeElement?.closest('[data-testid="search-pick"]')
      );
      // eslint-disable-next-line no-await-in-loop
      await boxHasKeyboard(label);
      // eslint-disable-next-line no-await-in-loop
      await press('Escape');
      // eslint-disable-next-line no-await-in-loop
      await box().waitFor({ state: 'detached' });
    }
  });
await belowChip(narrow, 'narrow');
await belowChip(desktop, 'desktop');

// ---- A sheet on a phone ----

await check('on a phone the box is a sheet that names its filter', async () => {
  await open('/home/search/', phone);
  await page.getByTestId('search-page-filters').waitFor();
  await page.getByRole('button', { name: 'From a person', exact: true }).tap();
  await row(ME).waitFor();
  await box().getByRole('heading', { name: 'From a person' }).waitFor();
  assert.equal(
    await field().evaluate((one) => one === document.activeElement),
    false,
    'the list is seen before the keyboard'
  );
  await settled();
  const high = (await box().boundingBox()).height;
  await field().tap();
  await type('ada');
  await becomes(rows, [ADA, OTHER_ADA], 'found');
  await settled();
  assert.ok((await box().boundingBox()).height >= high - 1, 'it does not get lower');
  await press('Escape');
  await becomes(() => field().inputValue(), '', 'Escape takes the words first');
  assert.equal(await box().count(), 1);
  await row(ADA).tap();
  await becomes(chosen, [ADA], 'ticked');
  await page.evaluate(() => window.history.back());
  await box().waitFor({ state: 'detached' });
  await becomes(() => inAddress('senders'), ADA, 'it counts');
  await settled();
  assert.equal(await inAddress('senders'), ADA, 'and stays');
});

await check('rows are high enough for a finger, reactions fit a phone', async () => {
  await open('/home/search/', phone);
  await page.getByRole('button', { name: 'Reactions', exact: true }).tap();
  await row('u:\u{1F389}').waitFor();
  if (engine !== 'firefox')
    assert.equal(Math.round((await row('u:\u{1F389}').boundingBox()).height), 48);
  await row('u:\u{1F389}').tap();
  await box().getByLabel('By', { exact: true }).tap();
  await row(ALICE).tap();
  const add = box().getByRole('button', { name: 'Add', exact: true });
  const at = await add.boundingBox();
  assert.ok(at.y + at.height <= 915, 'the button is in sight');
  await add.tap();
  await box().waitFor({ state: 'detached' });
  await until(
    () => inAddress('reactions'),
    (got) => got?.includes(ALICE) || got?.includes('alice'),
    'the filter'
  );
  await settled();
  await page.getByRole('button', { name: /^Filters/ }).tap();
  await page.getByRole('button', { name: 'Remove by Alice' }).waitFor();
});

// ---- The search itself goes ----

await check('what is ticked does not count when the search itself goes', async () => {
  await open('/home/search/', narrow);
  await page.getByRole('button', { name: 'From a person', exact: true }).click();
  await row(ALICE).click();
  await page.evaluate(() => {
    window.location.hash = '#/home/';
  });
  await box().waitFor({ state: 'detached' });
  await settled();
  assert.equal(await page.evaluate(() => window.location.hash), '#/home/');
});

if (errors.length > 0) failed.push(`page errors: ${errors.join('; ')}`);
await browser.close();
console.log(`search-pick: ${checks - failed.length} of ${checks} checks passed`);
if (failed.length > 0) {
  console.log(`failed: ${failed.join('; ')}`);
  process.exit(1);
}
