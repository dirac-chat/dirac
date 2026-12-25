// The filters of the message search in the whole client on the mock backend:
// on a phone, where each of them opens as a sheet with an entry of its own in
// the browser's history, and in the bar of a room's header. See the README.

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const base = process.env.WHOLE_APP_TEST_URL ?? 'http://127.0.0.1:8099';
const browser = await openHarnessBrowser(process.env.WHOLE_APP_TEST_BROWSER ?? 'msedge');
const phone = { viewport: { width: 412, height: 915 } };
const tablet = {
  viewport: { width: 1300, height: 900 },
  hasTouch: true,
  userAgent:
    'Mozilla/5.0 (Linux; Android 15; Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
};
const desktop = { viewport: { width: 1300, height: 900 } };

const HERE = '!here:example.org';
const ELSEWHERE = '!elsewhere:example.org';
const ALICE = '@alice:example.org';
const BOB = '@bob:example.org';

let page;
const errors = [];
const sheets = () => page.locator('[data-vaul-drawer]');
const search = () =>
  page.evaluate(() => new URLSearchParams(window.location.hash.split('?')[1] ?? '').toString());
const button = (name) => page.getByRole('button', { name, exact: true });
/** The button of the filters' window, with their number. */
const filters = () => page.getByRole('button', { name: /^Filters/ });

/** Asks until `check` is content, and gives what it asked for. */
const until = async (ask, check, what) => {
  const deadline = Date.now() + 5000;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const got = await ask();
    if (check(got)) return got;
    if (Date.now() > deadline) assert.fail(`${what}: ${JSON.stringify(got)}`);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForTimeout(25);
  }
};
const searches = (wanted, what) =>
  until(
    search,
    (got) => {
      const params = new URLSearchParams(got);
      return Object.entries(wanted).every(([key, value]) =>
        value === undefined ? !params.has(key) : params.get(key)?.includes(value)
      );
    },
    what
  );
const sheetsOpen = (count, what) =>
  until(
    () => sheets().count(),
    (got) => got === count,
    what
  );
/** Nothing more comes: what a late step of the history would still change. */
const settled = () => page.waitForTimeout(300);
const back = () => page.evaluate(() => window.history.back());

const open = async (address, view = phone, before) => {
  await page?.context().close();
  const context = await browser.newContext(view);
  page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror', (error) => errors.push(error.message));
  if (before) await page.goto(before, { waitUntil: 'commit' });
  await page.goto(`${base}/tests/whole-app.html#${address}`);
  await page.waitForFunction(() => window.wholeApp);
  await page.evaluate(
    (items) =>
      window.wholeApp.answer('search.suggest', {
        result: { items, stamp: { revision: 1, session: 'harness' } },
      }),
    [ALICE, BOB]
  );
};
const openSearch = async () => {
  await open('/home/search/');
  await page.getByTestId('search-page-filters').waitFor();
};
const person = (userId) => page.locator(`[data-pick-row="${userId}"]`);
const ticked = (userId, on = true) =>
  page.locator(`[data-pick-row="${userId}"][aria-checked="${on}"]`).waitFor();
const setDate = async (label, value) => {
  await button(label).click();
  await page.locator('input[type="datetime-local"]').fill(value);
  await button('Save').click();
};

const failed = [];
let checks = 0;
const check = async (name, body) => {
  checks += 1;
  try {
    await body();
  } catch (error) {
    failed.push(name);
    console.log(`FAIL ${name}\n  ${error.message.split('\n').slice(0, 12).join('\n  ')}`);
  }
};

await check('a date saved on a phone stays, and Back takes it off again', async () => {
  await openSearch();
  await setDate('After a date', '2026-03-04T05:06');
  await searches({ afterTs: '1' }, 'the first date is in the address');
  await settled();
  await searches({ afterTs: '1' }, 'and stays there');
  await sheetsOpen(0, 'its sheet closed');
  await filters().click();
  await setDate('Before a date', '2026-04-05T06:07');
  await searches({ afterTs: '1', beforeTs: '1' }, 'the second one too');
  await sheetsOpen(1, 'the filters stay open under the date');
  await settled();
  await searches({ afterTs: '1', beforeTs: '1' }, 'both stay');
  await back();
  await sheetsOpen(0, 'Back closes the filters');
  await settled();
  await searches({ afterTs: '1', beforeTs: '1' }, 'and nothing else');
  await back();
  await searches({ afterTs: '1', beforeTs: undefined }, 'Back leaves the second search');
  await back();
  await searches({ afterTs: undefined }, 'and then the first');
  await page.getByTestId('search-page-filters').waitFor();
});

await check('the rooms are listed on a phone, and one can be picked', async () => {
  await openSearch();
  // Once the page is quiet: nothing else then draws the list a second time.
  await page.waitForTimeout(1500);
  await button('In rooms').click();
  await person(HERE).waitFor();
  await person(ELSEWHERE).click();
  await ticked(ELSEWHERE);
  await settled();
  await sheetsOpen(1, 'the rooms stay open');
  await back();
  await sheetsOpen(0, 'they close');
  await searches({ rooms: 'elsewhere' }, 'the room is in the address');
  await settled();
  await searches({ rooms: 'elsewhere' }, 'and stays there');
  await button('In rooms').click();
  await person(HERE).waitFor();
  await ticked(ELSEWHERE);
});

const pickPeople = (name, close) =>
  check(`two people are picked in one go, and ${name} closes one sheet`, async () => {
    await openSearch();
    await button('From a person').click();
    await person(ALICE).click();
    await ticked(ALICE);
    await person(BOB).click();
    await ticked(BOB);
    await settled();
    await sheetsOpen(1, 'the people stay open');
    await searches({ senders: undefined }, 'nothing is searched yet');
    await close();
    await sheetsOpen(0, 'they close');
    await searches({ senders: BOB }, 'both are in the address');
    await settled();
    const both = await searches({ senders: BOB }, 'the people stay picked');
    assert.ok(both.includes(encodeURIComponent(ALICE)), both);
    // The same from the filters' own window: the topmost sheet goes first.
    await filters().click();
    await sheets().getByRole('button', { name: 'From a person', exact: true }).click();
    await person(BOB).click();
    await ticked(BOB, false);
    await settled();
    await sheetsOpen(2, 'the people are open over the filters');
    await close();
    await sheetsOpen(1, 'the people close');
    await searches({ senders: ALICE }, 'one of them is left');
    await settled();
    await sheetsOpen(1, 'the filters stay');
    await close();
    await sheetsOpen(0, 'the filters close');
    await settled();
    assert.ok(!(await search()).includes('bob'), 'the search stays');
    // What was picked in one go is one step back.
    await back();
    await searches({ senders: BOB }, 'one step back');
    await back();
    await searches({ senders: undefined }, 'two steps');
  });
await pickPeople('Back', back);
await pickPeople('Escape', () => page.keyboard.press('Escape'));
await pickPeople('a tap beside it', () =>
  page
    .locator('[data-vaul-overlay]')
    .last()
    .click({ position: { x: 200, y: 20 } })
);

await check('the last filter taken off in the window leaves it open', async () => {
  await openSearch();
  await button('From a person').click();
  await person(ALICE).click();
  await ticked(ALICE);
  await settled();
  await back();
  await sheetsOpen(0, 'the people close');
  await filters().click();
  await sheets().getByRole('button', { name: 'From a person', exact: true }).click();
  await person(ALICE).click();
  await ticked(ALICE, false);
  await settled();
  await sheetsOpen(2, 'both sheets stay');
  await back();
  await sheetsOpen(1, 'the filters stay open');
  await searches({ senders: undefined }, 'nobody is picked');
  await settled();
  await sheetsOpen(1, 'and stay so');
  await button('Done').click();
  await sheetsOpen(0, 'they close');
  await page.getByTestId('search-page-filters').waitFor();
});

await check('the order picked on a phone stays', async () => {
  await openSearch();
  await button('Newest').click();
  await button('Relevance').click();
  await searches({ order: 'rank' }, 'it is in the address');
  await settled();
  await searches({ order: 'rank' }, 'it stays');
  await back();
  await searches({ order: undefined }, 'one step back');
});

await check('on a tablet the filters of a search beside a room keep it too', async () => {
  await open(`/home/${encodeURIComponent(HERE)}/`, tablet);
  await page.getByRole('textbox', { name: 'Search messages' }).fill('hello');
  await page.keyboard.press('Enter');
  await page.getByTestId('side-search-controls').waitFor();
  // Under a finger the boxes are sheets there too.
  await filters().tap();
  await button('After a date').tap();
  await page.locator('input[type="datetime-local"]').fill('2026-03-04T05:06');
  await button('Save').tap();
  await searches({ term: 'hello', afterTs: '1' }, 'the date is in the address');
  await sheetsOpen(1, 'the filters stay open under the date');
  await settled();
  await button('Mentions you').tap();
  await searches({ afterTs: '1', mentionedUser: 'true' }, 'and a second filter');
  await settled();
  await back();
  await sheetsOpen(0, 'Back closes the filters');
  await settled();
  await searches({ afterTs: '1', mentionedUser: 'true' }, 'and nothing else');
});

await check('a page opened from another sheet stays, and Back leaves it', async () => {
  const before = `${base}/before`;
  await open('/home/', phone, before);
  const at = () => page.evaluate(() => window.location.hash);
  await until(at, (got) => got === '#/home/', 'the list shows');
  await button('Add').click();
  await sheets().getByText('Explore Rooms').click();
  await until(at, (got) => got.startsWith('#/explore/'), 'the page is opened');
  await sheetsOpen(0, 'the sheet closes');
  await settled();
  assert.match(await at(), /^#\/explore\//);
  await back();
  await until(at, (got) => got === '#/home/', 'one step back');
  await settled();
  // No step is left over from the sheet.
  await back();
  await until(
    () => page.url(),
    (got) => got === before,
    'the next step leaves the app'
  );
});

await check(
  'Back puts the words before into the field, also after a blank behind a word',
  async () => {
    await openSearch();
    const field = page.locator('input[name="searchInput"]');
    const says = (words) =>
      until(
        () => field.inputValue(),
        (got) => got === words,
        `the field says "${words}"`
      );
    await field.fill('harbor');
    await field.press('Enter');
    await searches({ term: 'harbor' }, 'the first search');
    await field.fill('anchor ');
    await field.press('Enter');
    await searches({ term: 'anchor' }, 'the second search');
    // The address names the search before the page shows it, and nobody is that quick.
    await settled();
    await back();
    await searches({ term: 'harbor' }, 'back at the first');
    await says('harbor');
    // Words not sent yet stay.
    await field.fill('mooring ');
    await back();
    await searches({ term: undefined }, 'back before the first');
    await settled();
    assert.equal(await field.inputValue(), 'mooring ');
  }
);

await check('Back at once puts the words before into the field, too', async () => {
  await openSearch();
  const field = page.locator('input[name="searchInput"]');
  await field.fill('harbor');
  await field.press('Enter');
  await searches({ term: 'harbor' }, 'the first search');
  await settled();
  await field.fill('anchor ');
  // One step back before the page has drawn the second search.
  await field.evaluate(async (input) => {
    const back = new Promise((resolve) => {
      window.addEventListener('popstate', resolve, { once: true });
    });
    /** @type {HTMLInputElement} */ (input).form?.requestSubmit();
    window.history.back();
    await back;
  });
  await searches({ term: 'harbor' }, 'back at the first');
  await until(
    () => field.inputValue(),
    (got) => got === 'harbor',
    'the field says "harbor"'
  );
  // Words like those sent before, not sent yet, stay.
  await field.fill('anchor');
  await back();
  await searches({ term: undefined }, 'back before the first');
  await settled();
  assert.equal(await field.inputValue(), 'anchor');
});

await check('a search of this room suggests the people of this room', async () => {
  await open(`/home/${encodeURIComponent(HERE)}/`, desktop);
  await page.getByRole('textbox', { name: 'Search messages' }).click();
  const asked = () =>
    page.evaluate(() =>
      window.mockBackend
        .calls()
        .filter((call) => call.method === 'search.suggest')
        .map((call) => Object(call.params))
        // Those of the other boxes are got ready as well.
        .filter(({ kind }) => kind === 'senders')
        .map(({ kind, rooms }) => ({ kind, rooms: [...rooms].sort() }))
    );
  const menu = page.getByTestId('header-search-filters');
  await menu.getByRole('button', { name: 'This room, #Harbor' }).click();
  await menu.getByRole('button', { name: 'From a person' }).click();
  await person(ALICE).waitFor();
  const first = await until(asked, (got) => got.length > 0, 'people are asked for');
  assert.deepEqual(first.at(-1), { kind: 'senders', rooms: [HERE] });
  // Until the picker has the focus, Escape is the menu's and closes it.
  await until(
    () => page.evaluate(() => !!document.activeElement?.closest('[data-testid="search-pick"]')),
    (got) => got,
    'the picker has the focus'
  );
  await page.keyboard.press('Escape');
  await person(ALICE).waitFor({ state: 'detached' });
  await menu.getByRole('button', { name: 'All of Home' }).click();
  await menu.getByRole('button', { name: 'From a person' }).click();
  const second = await until(asked, (got) => got.length > first.length, 'they are asked again');
  assert.equal(second.at(-1).rooms.length, 2, 'the whole scope offers everyone in it');
});

if (errors.length > 0) failed.push(`page errors: ${errors.join('; ')}`);
await browser.close();
console.log(`search-filters: ${checks - failed.length} of ${checks} checks passed`);
if (failed.length > 0) {
  console.log(`failed: ${failed.join('; ')}`);
  process.exit(1);
}
