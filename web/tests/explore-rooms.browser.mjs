// Explore Rooms: the tabs of the servers, the field, the lists with their
// pages, joining, and what is asked for it, beside the real Home list, in a
// wide window, on a tablet and a phone.
//
// EXPLORE_ROOMS_ONLY runs the checks whose name has it; EXPLORE_ROOMS_SHOTS is
// a directory to leave pictures in.
import assert from 'node:assert/strict';
import path from 'node:path';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { lostNames, pastEdge } from './support/largeLetters.mjs';

const origin = process.env.EXPLORE_ROOMS_TEST_URL ?? 'http://127.0.0.1:8099';
const browser = await openHarnessBrowser(process.env.EXPLORE_ROOMS_TEST_BROWSER ?? 'msedge');
const only = process.env.EXPLORE_ROOMS_ONLY;
const shots = process.env.EXPLORE_ROOMS_SHOTS;

const VIEWS = {
  wide: { viewport: { width: 1440, height: 900 } },
  narrow: { viewport: { width: 760, height: 900 } },
  tablet: { viewport: { width: 1024, height: 1366 }, hasTouch: true, isMobile: true },
  phone: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
};
const OWN = 'harbor.example';
const LIST = '/_matrix/client/v3/publicRooms';

const open = async (
  view,
  { query = '', at = '/explore/', clock = false, scheme = 'dark' } = {}
) => {
  const context = await browser.newContext({
    ...VIEWS[view],
    colorScheme: scheme === 'light' ? 'light' : 'dark',
    deviceScaleFactor: shots ? 2 : 1,
    reducedMotion: 'reduce',
    locale: 'en-US',
    timezoneId: 'UTC',
  });
  const page = await context.newPage();
  if (clock) await page.clock.install();
  const problems = [];
  const told = [];
  page.on('pageerror', (error) => problems.push(String(error)));
  // A part that broke is replaced by a message, and says why in the console.
  page.on('console', (message) => {
    if (message.type() === 'error') told.push(message.text());
  });
  await page.goto(`${origin}/tests/explore-rooms.html?${query}#${at}`);
  const main = page.getByTestId('explore-rooms');
  const tab = (name) => page.getByRole('tab', { name, exact: true });
  const row = (id) => main.locator(`[data-row="!${id}:${OWN}"]`);
  const asked = () => page.evaluate(() => window.mockBackend.calls());
  return {
    context,
    page,
    main,
    tab,
    row,
    field: page.locator('input[name="searchInput"]'),
    count: main.locator('[data-count]'),
    /** The requests for lists: whose, and what for. */
    lists: async () =>
      (await asked())
        .filter(({ params }) => params?.path === LIST)
        .map(({ params }) => ({ server: params.query[0][1], ...params.body })),
    summaries: async () =>
      (await asked()).filter(({ params }) => params?.path?.includes('summary')).length,
    joins: async () =>
      (await asked()).filter(({ method }) => method === 'room.join').map(({ params }) => params),
    world: (change) => page.evaluate((to) => Object.assign(window.exploreWorld, to), change),
    fail: (what, words) =>
      page.evaluate(
        ([one, said]) => {
          if (said) window.exploreWorld.failing[one] = said;
          else delete window.exploreWorld.failing[one];
        },
        [what, words]
      ),
    /** Waits until the tab is the chosen one, whatever its list does. */
    opened: (name) => tab(name).and(page.locator('[aria-selected=true]')).waitFor(),
    address: () => page.evaluate(() => window.location.hash.slice(1)),
    shot: async (name) => {
      if (shots) await page.screenshot({ path: path.join(shots, `explore-${name}.png`) });
    },
    close: async () => {
      assert.deepEqual(problems, []);
      const broken = await page.getByText("couldn't be displayed").count();
      assert.equal(broken, 0, told.join('\n'));
      assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
      await context.close();
    },
  };
};

/** What is said of the tabs, in their order. */
const tabNames = (page) => page.getByRole('tab').allInnerTexts();
const focused = (page) =>
  page.evaluate(
    () => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.innerText
  );
const settled = (page) => page.waitForTimeout(150);

const CHECKS = {
  'the page begins at the own server, beside the Home list': async () => {
    const at = await open('wide', { at: '/home/' });
    const { page, main, tab, row, count } = at;
    const list = page.getByTestId('home-room-list');
    await list
      .getByText(/^Own room /)
      .first()
      .waitFor();
    const kept = await list.evaluateHandle((element) => {
      const scroller = element.parentElement;
      scroller.scrollTop = 120;
      return element;
    });
    const entries = await list
      .locator('a')
      .evaluateAll((links) => links.slice(0, 4).map((link) => link.textContent));
    assert.deepEqual(entries, ['Notifications', 'Invites', 'Message Search', 'Explore Rooms']);
    const entry = page.getByTestId('home-explore-rooms');
    assert.equal(await entry.getAttribute('aria-selected'), 'false');
    await entry.getByRole('link').evaluate((link) => link.click());
    await row('book-swap').waitFor();
    assert.equal(await entry.getAttribute('aria-selected'), 'true');
    assert.equal(await at.address(), `/explore/${OWN}`);
    // The very same list, where it was.
    assert.equal(await kept.evaluate((element) => element.isConnected), true);
    assert.equal(await kept.evaluate((element) => element.parentElement.scrollTop), 120);
    await tab('Libera.Chat (IRC)').waitFor();
    assert.deepEqual(
      (await tabNames(page)).map((name) => name.replace(/\s+/g, ' ')),
      [
        'harbor.example Yours',
        'rooms.example',
        'matrix.example',
        'Libera.Chat (IRC)',
        'Suggested by Dirac',
      ]
    );
    assert.equal(await count.innerText(), '9 rooms and spaces');
    assert.equal(await main.locator('[data-row]').count(), 9);
    // One request for the list, none about the suggestions.
    assert.deepEqual(await at.lists(), [{ server: OWN, limit: 40 }]);
    assert.equal(await at.summaries(), 0);
    await kept.evaluate((element) => {
      const scroller = element.parentElement;
      scroller.scrollTop = 0;
    });
    await at.shot('desktop');
    await at.close();
  },

  'lines keep their distance, and typing a server moves nothing': async () => {
    for (const view of ['wide', 'phone']) {
      const at = await open(view);
      const { page, main, field } = at;
      const row = at.row('cooking');
      await row.waitFor();
      const box = async (locator) => {
        const { y, height } = await locator.boundingBox();
        return { top: Math.round(y), bottom: Math.round(y + height), height: Math.round(height) };
      };
      const tabs = main.locator('[data-no-swipe]');
      const before = { tabs: await box(tabs), field: await box(field), row: await box(row) };
      assert.equal(before.tabs.height, 57, 'the row of tabs, with its line');
      assert.equal(before.row.height, 69, 'one line of topic, with the line below');
      const kinds = main.getByRole('group', { name: 'Show' });
      const tools = await box(kinds.locator('..'));
      assert.equal(tools.bottom - 1 - (await box(kinds)).bottom, 12, 'kinds to line');

      await page.getByRole('button', { name: 'Add server', exact: true }).click();
      const line = before.tabs.bottom - 1;
      for (const part of [
        page.locator('label', { has: page.locator('input[name="serverInput"]') }),
        main.getByRole('button', { name: 'Add', exact: true }),
        main.getByRole('button', { name: 'Cancel', exact: true }),
      ]) {
        const { bottom, height } = await box(part);
        assert.equal(height, 32);
        assert.equal(line - bottom, 12);
      }
      const after = { tabs: await box(tabs), field: await box(field), row: await box(row) };
      assert.deepEqual(after, before);
      await page.keyboard.press('Escape');

      await at.fail('rooms.example', 'Failed to reach rooms.example');
      await at.tab('rooms.example').evaluate((element) => element.click());
      const notice = main.getByRole('alert').locator('..');
      await notice.waitFor();
      assert.equal((await box(notice)).top - (await box(kinds.locator('..'))).bottom, 12);
      await at.close();
    }
  },

  'the bare address leads on, and Back does not come to it': async () => {
    for (const view of ['wide', 'phone']) {
      const at = await open(view, { at: '/home/' });
      await at.page.evaluate(() => {
        window.location.hash = '#/explore/';
      });
      await at.row('book-swap').waitFor();
      assert.equal(await at.address(), `/explore/${OWN}`);
      await at.page.goBack();
      await at.page.waitForFunction(() => window.location.hash.startsWith('#/home'));
      await at.close();
    }
  },

  'the keys go through the tabs and open none': async () => {
    const at = await open('wide');
    const { page, tab } = at;
    await tab('Libera.Chat (IRC)').waitFor();
    await tab('harbor.example Yours').focus();
    assert.equal(await page.locator('[role=tab][tabindex="0"]').count(), 1);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focused(page), 'matrix.example');
    await page.keyboard.press('End');
    assert.equal(await focused(page), 'Suggested by Dirac');
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowRight');
    await settled(page);
    assert.equal((await at.lists()).length, 1);
    assert.equal(await at.summaries(), 0);
    await page.keyboard.press('Enter');
    await at.row('c1').waitFor();
    assert.equal(await tab('rooms.example').getAttribute('aria-selected'), 'true');
    assert.equal(await page.getByRole('tabpanel', { name: 'rooms.example' }).count(), 1);
    await at.close();
  },

  'an added server stays until it is taken away': async () => {
    const at = await open('wide');
    const { page, tab, field } = at;
    const add = page.getByRole('button', { name: 'Add server', exact: true });
    const name = page.locator('input[name="serverInput"]');
    await at.row('book-swap').waitFor();
    await add.click();
    await name.fill('not_a_name');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Not a name', exact: true }).waitFor();
    await name.press('End');
    await name.pressSequentially('x');
    await at.main.getByRole('button', { name: 'Add', exact: true }).waitFor();
    await name.press('Escape');
    assert.equal(await focused(page), 'Add server');
    assert.equal((await at.lists()).length, 1);

    // One that has a tab is opened, not added.
    await add.click();
    await name.fill('https://Matrix.example/rooms');
    await at.shot('add');
    await at.main.getByRole('button', { name: 'Add', exact: true }).click();
    await at.row('photo').waitFor();
    assert.equal(await focused(page), 'matrix.example');
    assert.equal(await page.getByRole('button', { name: /^Remove / }).count(), 0);

    await field.fill('choir');
    await add.click();
    await name.fill('@ada:maple.example');
    await page.keyboard.press('Enter');
    await at.row('choir').waitFor();
    assert.equal(await focused(page), 'maple.example');
    assert.equal(await field.inputValue(), 'choir', 'what is typed goes along');
    await page.reload();
    await tab('maple.example').waitFor();
    await tab('matrix.example').click();
    await at.main.getByText('No rooms found', { exact: true }).waitFor();

    await tab('maple.example').click();
    await at.opened('maple.example');
    await at.row('choir').waitFor();
    await at.shot('added');
    await page.getByRole('button', { name: 'Remove maple.example', exact: true }).click();
    await at.opened('harbor.example Yours');
    await at.row('choir').waitFor();
    assert.equal(await field.inputValue(), 'choir');
    await settled(page);
    assert.equal(await tab('maple.example').count(), 0);
    await page.reload();
    await at.row('choir').waitFor();
    assert.equal(await tab('maple.example').count(), 0);
    await at.close();
  },

  'a server come to by its address has a tab until the app closes': async () => {
    const at = await open('wide', { at: '/explore/maple.example/' });
    const { page, tab } = at;
    await at.row('choir').waitFor();
    await tab('matrix.example').click();
    await at.row('photo').waitFor();
    await tab('maple.example').focus();
    await page.keyboard.press('Delete');
    await tab('maple.example').waitFor({ state: 'detached' });
    assert.equal(await focused(page), 'matrix.example');
    assert.equal(await tab('matrix.example').getAttribute('aria-selected'), 'true');
    await page.reload();
    await at.row('photo').waitFor();
    assert.equal(await tab('maple.example').count(), 0);
    await at.close();
  },

  'a search goes along to other servers, and Back undoes it step by step': async () => {
    const at = await open('wide');
    const { page, tab, field, count } = at;
    await at.row('book-swap').waitFor();
    await field.pressSequentially('linux');
    const search = page.getByRole('button', { name: 'Search', exact: true });
    await search.waitFor();
    await settled(page);
    assert.equal((await at.lists()).length, 1, 'typing asks nothing');
    await page.keyboard.press('Enter');
    await count.filter({ hasText: '1 found' }).waitFor();
    assert.equal(await search.count(), 0);
    await tab('matrix.example').click();
    await at.row('linux-all').waitFor();
    assert.equal(await count.innerText(), '1 found');
    await at.shot('search');
    await page.getByRole('button', { name: 'Spaces', exact: true }).click();
    await at.main.getByText('No rooms found', { exact: true }).waitFor();
    await at.shot('empty');
    assert.deepEqual((await at.lists()).at(-1), {
      server: 'matrix.example',
      limit: 40,
      filter: { generic_search_term: 'linux', room_types: ['m.space'] },
    });
    // What is typed and not sent goes along too, and so does the kind.
    await field.fill('photo');
    await tab('rooms.example').click();
    await at.opened('rooms.example');
    await at.main.getByText('No rooms found', { exact: true }).waitFor();
    assert.deepEqual((await at.lists()).at(-1).filter, {
      generic_search_term: 'photo',
      room_types: ['m.space'],
    });
    await page.goBack();
    await tab('matrix.example').and(page.locator('[aria-selected=true]')).waitFor();
    assert.equal(await field.inputValue(), 'linux');
    await page.goBack();
    await at.row('linux-all').waitFor();
    await page.goBack();
    await tab('harbor.example Yours').and(page.locator('[aria-selected=true]')).waitFor();
    await page.goBack();
    await at.row('book-swap').waitFor();
    assert.equal(await field.inputValue(), '');
    await page.goForward();
    await count.filter({ hasText: '1 found' }).waitFor();
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await at.row('book-swap').waitFor();
    assert.equal(await focused(page), 'Find rooms on harbor.example, or paste an address');
    await at.close();
  },

  'a list goes on by itself, and is not asked for again': async () => {
    const at = await open('wide', { clock: true });
    const { page, main, tab } = at;
    await at.row('book-swap').waitFor();
    await tab('rooms.example').click();
    await at.row('c39').waitFor({ state: 'attached' });
    await settled(page);
    assert.equal((await at.lists()).length, 2, 'the end is far');
    await at.row('c39').scrollIntoViewIfNeeded();
    await at.row('c79').waitFor({ state: 'attached' });
    await at.row('c79').scrollIntoViewIfNeeded();
    await at.row('c99').waitFor({ state: 'attached' });
    await at.row('c99').scrollIntoViewIfNeeded();
    await settled(page);
    assert.equal(await main.locator('[data-row]').count(), 100, 'each room once');
    assert.equal(await at.count.innerText(), '100 rooms and spaces');
    assert.deepEqual(
      (await at.lists()).map(({ since }) => since),
      [undefined, undefined, '40', '80']
    );
    // Come back to within five minutes: all of it, and no request.
    await tab('harbor.example Yours').click();
    await at.row('book-swap').waitFor();
    await page.goBack();
    await at.row('c99').waitFor({ state: 'attached' });
    assert.equal(await main.locator('[data-row]').count(), 100);
    await page.goForward();
    await at.row('book-swap').waitFor();
    assert.equal((await at.lists()).length, 4);
    // Later the last list is there at once, not dimmed, while it is read again.
    await page.clock.fastForward('06:00');
    await at.world({ hold: true });
    await tab('rooms.example').click();
    await at.opened('rooms.example');
    assert.equal(await main.locator('[data-row]').count(), 100);
    assert.equal(await main.locator('[data-dim=true]').count(), 0);
    assert.equal(await main.locator('[data-waiting]').count(), 0);
    await page.waitForFunction(() => window.mockBackend.calls().length > 5);
    await page.evaluate(() => window.exploreWorld.release());
    await settled(page);
    assert.equal(await main.locator('[data-row]').count(), 100);
    assert.equal((await at.lists()).length, 5);
    await at.close();
  },

  'a next page that fails keeps the rooms and is tried again': async () => {
    const at = await open('wide', { at: '/explore/rooms.example/' });
    const { page, main } = at;
    await at.world({ failingPages: 'The gateway timed out' });
    await at.row('c39').scrollIntoViewIfNeeded();
    const end = main.locator('[data-list-end]');
    await end.getByText('The gateway timed out').waitFor();
    assert.equal(await main.locator('[data-row]').count(), 40);
    await main.getByText('Room number 38 of the collection.').scrollIntoViewIfNeeded();
    await settled(page);
    assert.equal((await at.lists()).length, 2, 'it is not tried again by itself');
    await at.shot('next-failed');
    await at.world({ failingPages: undefined });
    await end.getByRole('button', { name: 'Try again', exact: true }).click();
    await at.row('c79').waitFor({ state: 'attached' });
    await at.close();
  },

  'another search keeps the last list, dimmed, and a late answer stays with its own': async () => {
    const at = await open('wide');
    const { page, main, tab, field } = at;
    await at.row('book-swap').waitFor();
    await at.world({ hold: true });
    await field.fill('chess');
    await page.keyboard.press('Enter');
    await main.locator('[data-dim=true]').waitFor();
    assert.equal(await main.locator('[data-row]').count(), 9);
    assert.equal(await main.locator('[data-waiting]').count(), 0);
    // A server never opened has nothing to keep.
    await tab('matrix.example').click();
    await main.locator('[data-waiting]').waitFor();
    assert.equal(await main.locator('[data-row]').count(), 0);
    await at.shot('loading');
    await page.evaluate(() => window.exploreWorld.release());
    await main.getByText('No rooms found', { exact: true }).waitFor();
    assert.equal(await at.row('chess').count(), 0);
    await tab('harbor.example Yours').click();
    await at.row('chess').waitFor();
    assert.equal(await main.locator('[data-row]').count(), 1);
    await at.close();
  },

  'a server that fails says so, and the others work': async () => {
    const at = await open('wide');
    const { page, main, tab } = at;
    await at.row('book-swap').waitFor();
    await at.fail('matrix.example', 'Failed to reach matrix.example');
    await tab('matrix.example').click();
    const failed = main.getByRole('alert');
    await failed.waitFor();
    assert.equal(
      await failed.innerText(),
      'This server did not give its list. Failed to reach matrix.example'
    );
    await at.shot('failed');
    await tab('rooms.example').click();
    await at.row('c1').waitFor();
    await tab('matrix.example').click();
    await failed.waitFor();
    await at.fail('matrix.example', undefined);
    await main.getByRole('button', { name: 'Try again', exact: true }).click();
    await at.row('photo').waitFor();
    assert.equal(await failed.count(), 0);
    // Above what is shown already: here, the last search's list.
    await at.fail('matrix.example', 'Too busy');
    await main.getByRole('button', { name: 'Rooms', exact: true }).click();
    await failed.waitFor();
    assert.equal(await main.locator('[data-row]').count(), 3);
    await at.close();
  },

  'an address or a link shows the one room, on every tab': async () => {
    const at = await open('wide');
    const { page, main, tab, field } = at;
    await at.row('book-swap').waitFor();
    await field.fill('#photo:harbor.example');
    await page.keyboard.press('Enter');
    await at.row('photo').getByText('Photography', { exact: true }).waitFor();
    assert.equal(await main.locator('[data-row]').count(), 1);
    await at.shot('address');
    await tab('rooms.example').click();
    await at.row('photo').waitFor();
    await tab('Suggested by Dirac').click();
    assert.equal(await main.locator('[data-row]').count(), 1);
    assert.equal((await at.lists()).length, 1, 'no list is asked for');
    assert.equal(await at.summaries(), 1, 'one summary, kept');
    // The servers of a link go with it.
    await field.fill(
      'https://matrix.to/#/!dinner:harbor.example/$e?via=one.example&via=two.example'
    );
    await page.keyboard.press('Enter');
    await at.row('dinner').getByText('What is for dinner?').waitFor();
    await at.row('dinner').getByRole('button', { name: /^Join/ }).click();
    await at.row('dinner').getByText('Joined', { exact: true }).waitFor();
    assert.deepEqual(await at.joins(), [
      { idOrAlias: '!dinner:harbor.example', via: ['one.example', 'two.example'] },
    ]);
    // Not known to the homeserver: its address, and a way to try.
    await field.fill('#nowhere:far.example');
    await page.keyboard.press('Enter');
    const unknown = main.locator('[data-row="#nowhere:far.example"]');
    await unknown.getByRole('button', { name: 'Join: #nowhere', exact: true }).click();
    await unknown.getByText('No such room', { exact: true }).waitFor();
    await unknown.getByText('Try again', { exact: true }).waitFor();
    await at.close();
  },

  'with letters twice as large every room still has its name': async () => {
    const at = await open('phone');
    await at.row('garden').waitFor();
    assert.deepEqual(await lostNames(at.main, '[data-row] [class*=RowName]'), []);
    assert.deepEqual(await pastEdge(at.main, '[data-row] button'), []);
    await at.close();
  },

  'the keyboard stays at a room it joined, and an empty search is said': async () => {
    const at = await open('wide');
    const { page, field } = at;
    await at.row('garden').getByRole('button', { name: /^Join/ }).press('Enter');
    await at.row('garden').getByText('Joined', { exact: true }).waitFor();
    await settled(page);
    assert.equal(await focused(page), 'Garden neighbors');
    // A screen reader says what appears in a region that is there already.
    const said = at.main.locator('[role=status]');
    await said.evaluateAll((all) => all.forEach((one) => one.setAttribute('data-was', '')));
    await field.fill('zzz');
    await page.keyboard.press('Enter');
    const none = at.main.getByText('No rooms found', { exact: true });
    await none.waitFor();
    assert.equal(
      await none.evaluate((one) => one.closest('[role=status][data-was]') !== null),
      true
    );
    await at.close();
  },

  'joining stays on the page, until the room is there': async () => {
    const at = await open('wide');
    const { page, tab } = at;
    await at.world({ holdJoined: true });
    const garden = at.row('garden');
    await garden.waitFor();
    await garden.click({ position: { x: 300, y: 20 } });
    assert.equal(await at.address(), `/explore/${OWN}`, 'the row itself does nothing');
    await garden.getByRole('button', { name: 'Join: Garden neighbors', exact: true }).click();
    const busy = garden.locator('[aria-busy=true]');
    await busy.waitFor();
    await tab('matrix.example').click();
    await at.row('photo').waitFor();
    await tab('harbor.example Yours').click();
    await settled(page);
    assert.equal(await busy.count(), 1, 'it is still on its way');
    await page.evaluate(() => window.exploreWorld.arrive());
    await garden.getByText('Joined', { exact: true }).waitFor();
    assert.equal(await at.address(), `/explore/${OWN}`);

    assert.equal(await at.row('choir').getByText('Invite only', { exact: true }).count(), 1);
    assert.equal(await at.row('choir').getByRole('button').count(), 0);
    await at.fail('#chess:harbor.example', 'You are banned from this room');
    await at.row('chess').getByRole('button').click();
    await at.row('chess').getByText('You are banned from this room').waitFor();
    await at.row('chess').getByRole('button', { name: 'Try again: Chess in the park' }).waitFor();
    // Without an address, by its ID through the server that lists it.
    await tab('rooms.example').click();
    await at.row('c7').getByRole('button').click();
    await at.row('c8').getByRole('button').click();
    await page.waitForFunction(
      () => window.mockBackend.calls().filter(({ method }) => method === 'room.join').length === 4
    );
    assert.deepEqual((await at.joins()).slice(-2), [
      { idOrAlias: '!c7:harbor.example', via: ['rooms.example'] },
      { idOrAlias: '#c8:harbor.example', via: [] },
    ]);
    // A room one is in opens by its row, a space as a space.
    await tab('harbor.example Yours').click();
    await at.row('book-swap').click({ position: { x: 500, y: 20 } });
    await page.waitForFunction(() => /#\/home\/.*book-swap/.test(window.location.hash));
    await page.goBack();
    await at.row('garden').click({ position: { x: 500, y: 20 } });
    await page.waitForFunction(() => /^#\/[^/]*garden/.test(window.location.hash));
    await at.close();
  },

  'the suggestions are asked about once, and searched here': async () => {
    const at = await open('wide', { query: 'old=1' });
    const { page, main, tab, field, count } = at;
    await at.row('book-swap').waitFor();
    await tab('Suggested by Dirac').click();
    await at.row('photo').getByText('Photography', { exact: true }).waitFor();
    assert.equal(await main.locator('[data-row]').count(), 5);
    // The one the homeserver does not know stands with its address.
    await main
      .locator('[data-row="#gone:harbor.example"]')
      .getByText('#gone', { exact: true })
      .waitFor();
    await at.shot('suggested');
    const summaries = await at.summaries();
    assert.equal(summaries, 7, 'five rooms, and two addresses the homeserver does not know');
    await field.fill('recipes');
    await page.keyboard.press('Enter');
    await count.filter({ hasText: '1 found' }).waitFor();
    await page.getByRole('button', { name: 'Spaces', exact: true }).click();
    await main.getByText('No rooms found', { exact: true }).waitFor();
    assert.equal((await at.lists()).length, 1);
    await at.close();
  },

  'an own server with next to nothing leads to the suggestions': async () => {
    for (const few of [0, 1]) {
      const at = await open('wide', { query: `few=${few}` });
      const lead = at.main.locator('[data-suggestions]');
      await lead.waitFor();
      assert.equal(await at.main.getByText('No public rooms', { exact: true }).count(), 1 - few);
      if (few) await at.shot('few');
      else await at.shot('none');
      await lead.getByRole('button', { name: 'Suggested by Dirac', exact: true }).click();
      await at.row('photo').waitFor();
      await at.close();
    }
  },

  'a network behind the own server is a tab': async () => {
    const at = await open('wide');
    await at.tab('Libera.Chat (IRC)').click();
    await at.row('irc-astronomy').waitFor();
    assert.deepEqual((await at.lists()).at(-1), {
      server: OWN,
      limit: 40,
      third_party_instance_id: 'irc-libera',
    });
    assert.equal(
      await at.field.getAttribute('placeholder'),
      'Find rooms on Libera.Chat (IRC), or paste an address'
    );
    await at.page.reload();
    await at.row('irc-astronomy').waitFor();
    assert.equal(await at.tab('Libera.Chat (IRC)').getAttribute('aria-selected'), 'true');
    await at.close();
  },

  'the page says whose it is only where there are several accounts': async () => {
    const alone = await open('wide');
    await alone.row('book-swap').waitFor();
    assert.equal(await alone.page.getByTestId('page-account').count(), 0);
    await alone.close();
    const at = await open('wide', { query: 'accounts=2' });
    await at.page.getByTestId('page-account').getByText('Mika Arai', { exact: true }).waitFor();
    await at.shot('accounts');
    await at.close();
  },

  'the plus menu opens the own server': async () => {
    const at = await open('wide', { at: '/explore/matrix.example/?term=linux' });
    await at.row('linux-all').waitFor();
    await at.page.getByTestId('create-tab').click();
    const entry = at.page.getByTestId('explore-tab');
    await entry.getByText('Explore Rooms', { exact: true }).waitFor();
    await entry.click();
    await at.row('book-swap').waitFor();
    assert.equal(await at.address(), `/explore/${OWN}`);
    await at.close();
  },

  'a long topic opens in its place': async () => {
    const at = await open('narrow');
    const bikes = at.row('bikes');
    const more = bikes.getByRole('button', { name: 'more of the topic of Bike kitchen' });
    await more.click();
    assert.equal(await at.address(), `/explore/${OWN}`);
    await bikes.getByRole('button', { name: 'less of the topic of Bike kitchen' }).waitFor();
    await at.shot('narrow');
    await at.close();
  },

  'on a phone it covers the Home list, and the arrow leads there': async () => {
    const at = await open('phone', { query: 'accounts=2' });
    const { page, main, tab, field } = at;
    await at.row('book-swap').waitFor();
    await page.waitForTimeout(400);
    const wide = await page.evaluate(() => document.scrollingElement.scrollWidth);
    assert.ok(wide <= 390, `the page is ${wide} px wide`);
    assert.equal(await field.getAttribute('placeholder'), 'Find rooms on harbor.example');
    assert.equal(
      await field.getAttribute('aria-label'),
      'Find rooms on harbor.example, or paste an address'
    );
    await at.shot('phone');
    // The chosen tab is in view, clear of the arrows, also after turning.
    const clear = async (name) => {
      const box = await tab(name).boundingBox();
      const { width } = page.viewportSize();
      return box.x >= 0 && box.x + box.width <= width;
    };
    await tab('matrix.example').evaluate((element) => element.click());
    await at.row('photo').waitFor();
    assert.ok(await clear('matrix.example'));
    await page.setViewportSize({ width: 340, height: 700 });
    await settled(page);
    assert.ok(await clear('matrix.example'));
    await page.setViewportSize({ width: 390, height: 844 });
    await field.fill('linux');
    await page.keyboard.press('Enter');
    await at.row('linux-all').waitFor();
    assert.notEqual(
      await focused(page),
      'Find rooms on matrix.example, or paste an address',
      'the keyboard goes away'
    );
    await at.shot('phone-search');
    // A server's name is typed in the row, which it has to itself.
    await page.getByRole('button', { name: 'Add server', exact: true }).click();
    await page.locator('input[name="serverInput"]').fill('maple.example');
    assert.equal(await page.getByRole('tablist').isVisible(), false);
    await at.shot('phone-add');
    await main.getByRole('button', { name: 'Add', exact: true }).click();
    await page.getByRole('button', { name: 'Remove maple.example', exact: true }).waitFor();
    await settled(page);
    assert.ok(await clear('maple.example'));
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await at.row('choir').waitFor();
    await at.shot('phone-added');

    await main.getByRole('button', { name: 'Back', exact: true }).click();
    const entry = page.getByTestId('home-explore-rooms');
    await page.waitForTimeout(400);
    assert.equal(await entry.getAttribute('aria-selected'), 'true');
    await at.shot('phone-list');
    await entry.click();
    await at.row('book-swap').waitFor();
    await page.waitForTimeout(400);
    const at0 = await main.boundingBox();
    assert.equal(at0.x, 0, 'the page is back over the list');
    await at.close();
  },

  'it fits a tablet, in light colors too': async () => {
    const at = await open('tablet', { scheme: 'light' });
    await at.row('book-swap').waitFor();
    await at.tab('Libera.Chat (IRC)').waitFor();
    await at.shot('tablet-light');
    await at.close();
    if (!shots) return;
    for (const query of ['few=0', 'few=1']) {
      const phone = await open('phone', { query });
      await phone.main.locator('[data-suggestions]').waitFor();
      await phone.shot(query === 'few=0' ? 'phone-empty' : 'phone-few');
      await phone.close();
    }
    const phone = await open('phone', { at: '/explore/matrix.example/' });
    await phone.row('photo').waitFor();
    await phone.fail('rooms.example', 'Failed to reach rooms.example');
    await phone.tab('rooms.example').evaluate((element) => element.click());
    await phone.main.getByRole('alert').waitFor();
    await phone.shot('phone-failed');
    await phone.close();
  },
};

let failed = 0;
try {
  for (const [name, check] of Object.entries(CHECKS)) {
    if (only && !name.includes(only)) continue;
    try {
      await check();
      console.log(`pass: ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`FAIL: ${name}\n${error?.stack ?? error}`);
    }
  }
} finally {
  await browser.close();
}
if (failed) process.exit(1);
