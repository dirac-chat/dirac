// A search started again, in the whole app on the mock backend: it is asked
// anew, beside a room and on the full page, for the homeserver's rooms and
// for those of this device's index, and what is shown stays meanwhile.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { message } from './support/mediaFiles.mjs';

const TRAIL = '!trail:example.org';
const HARBOR = '!harbor:example.org';
const GUILD = '!guild:example.org';
const at = `/home/${TRAIL}`;
const inTrail = `rooms=${encodeURIComponent(TRAIL)}`;
const indexed = [
  ['change', TRAIL, { encrypted: true }],
  ['indexRooms', [TRAIL]],
];
const inGuild = [
  'setSpaces',
  [{ roomId: GUILD, children: [{ roomId: TRAIL, order: 'a', suggested: false, ts: 1 }] }],
];

const countShown = (view) => view.page.getByTestId('search-result-count').first();
const counts = (view, count) =>
  eventually(async () => /\d+/.exec(await countShown(view).innerText())?.[0], String(count));

/** The message IDs of the results, from top to bottom. */
const rows = (view) =>
  view.page
    .getByTestId('search-result')
    .evaluateAll((all) => all.map((one) => one.getAttribute('data-event-id')));

/** How often a search was asked so far, of the homeserver and of the index. */
const asks = async (view) => {
  const sent = (await view.asked('raw.request')).filter(({ path }) => path.endsWith('/search'));
  return sent.length + (await view.asked('search.messages')).length;
};

const say = (view, id) =>
  view.world('push', TRAIL, message(id, { msgtype: 'm.text', body: `Trail note 7 ${id}` }));

/** Types the words where a search is started, and sends them. */
const search = async (view, field, words = 'note 7') => {
  await field.click();
  await field.fill(words);
  await field.press('Enter');
};
const bar = (view) => view.page.getByRole('textbox', { name: 'Search messages' });
const pageField = (view) => view.page.getByPlaceholder('Search by keyword');

const result = (view, id) =>
  view.page.locator(`[data-testid="search-result"][data-event-id="$${id}"]`);

/** Where the first row stands, with the list at its top. */
const firstPlace = async (view) =>
  (await view.atRest(view.page.getByTestId('search-result').first())).y;

/** Waits until a result stands there: one above the list's top is not in sight. */
const takes = (view, id, place) =>
  eventually(
    async () => Math.abs((await view.atRest(result(view, id))).y - place) <= 1,
    true,
    `${id} at the top of the list`
  );

/** From now on the page's clock takes ten seconds for one. */
const slowClock = (page) =>
  page.evaluate(() => {
    const { now } = Date;
    const from = now();
    const slow = () => from + Math.round((now() - from) / 10);
    window.Date = new Proxy(Date, {
      get: (target, key) => (key === 'now' ? slow : Reflect.get(target, key)),
    });
  });

/** The search is asked once more; its rows stay until the answer, and what is new shows at the top. */
const asksAgain = async (view, field, id, count, wait = 0) => {
  const before = await rows(view);
  const asked = await asks(view);
  await say(view, id);
  await view.world('holdSearches');
  await search(view, field);
  await eventually(() => asks(view), asked + 1, 'asked once more');
  assert.deepEqual(await rows(view), before, 'the rows stay while it is asked');
  await counts(view, count - 1);
  const place = await firstPlace(view);
  if (wait) await view.page.waitForTimeout(wait);
  await view.world('releaseSearches');
  await counts(view, count);
  await takes(view, id, place);
  assert.equal((await rows(view))[0], `$${id}`, 'the newest first');
  assert.equal(await asks(view), asked + 1, 'and not more than once');
};

/** Waits for the room, and answers what an encrypted one asks as it opens for the first time. */
const opened = async (view, world) => {
  await view.message('Trail note 260').waitFor();
  if (world === indexed) await view.button('Keep off').click();
};

await mainViewSuite((check) => {
  [
    ['the homeserver found', 'note-200'],
    ['the index found', 'pier-20'],
  ].forEach(([who, id]) => {
    check(
      `opened at a row ${who}, the list is there also once the index has opened`,
      {
        at: `${at}?search=1&mode=unencrypted&term=note&at=%24${id}`,
        world: [
          ['change', HARBOR, { encrypted: true }],
          ...Array.from({ length: 40 }, (_, index) => [
            'push',
            HARBOR,
            message(`pier-${index + 1}`, { msgtype: 'm.text', body: `Pier note ${index + 1}` }),
          ]),
          ['openIndex'],
        ],
      },
      async (view) => {
        const { page } = view;
        const row = page.locator(`[data-testid="search-result"][data-event-id="$${id}"]`);
        const column = page.getByTestId('search-column');
        const place = async () => (await view.atRest(row)).y - (await column.boundingBox()).y;
        await page.getByTestId('search-result').first().waitFor();
        await page.waitForTimeout(500);
        const before = id === 'note-200' ? await place() : undefined;
        await view.world('indexRooms', [HARBOR]);
        await eventually(async () => (await rows(view)).includes('$pier-1'), true);
        await view.sees(row);
        await page.waitForTimeout(500);
        const after = await place();
        if (before !== undefined) {
          assert.ok(Math.abs(after - before) <= 1, `from ${before} to ${after}`);
        }
        assert.ok(after > -2 && after < 300, `at the top of the list: ${after}`);
      }
    );
  });

  // Both searches at once: the index answers first, the homeserver after it.
  [
    { when: 'soon', what: 'shows at the top', wait: 0, touch: false, shows: true },
    { when: 'late', what: 'moves no row on screen', wait: 2_500, touch: false, shows: false },
    {
      when: 'soon, the list touched,',
      what: 'moves no row on screen',
      wait: 0,
      touch: true,
      shows: false,
    },
  ].forEach(({ when, what, wait, touch, shows }) => {
    check(
      `the second answer to a search started again that comes ${when} ${what}`,
      {
        at: `${at}?search=1&mode=unencrypted&term=${encodeURIComponent('note 7')}`,
        world: [
          ['change', HARBOR, { encrypted: true }],
          ['indexRooms', [HARBOR]],
        ],
      },
      async (view) => {
        const { page } = view;
        await counts(view, 11);
        const place = await firstPlace(view);
        const pier = message('pier', { msgtype: 'm.text', body: 'Pier note 7' });
        await view.world('push', HARBOR, pier);
        await say(view, 'newest');
        await view.world('holdSearches');
        const asked = await asks(view);
        // What comes soon does so by the page's clock, also on a slow machine.
        if (!wait) await slowClock(page);
        await bar(view).click();
        await bar(view).press('Enter');
        await eventually(() => asks(view), asked + 2, 'both asked');
        await view.world('releaseIndexSearches');
        // The first answer: what is new is in sight.
        await takes(view, 'pier', place);
        if (touch) {
          await result(view, 'pier').hover();
          await page.mouse.move(1, 1);
        }
        if (wait) await page.waitForTimeout(wait);
        const { y } = await result(view, 'pier').boundingBox();
        await view.world('releaseSearches');
        await counts(view, 13);
        assert.deepEqual((await rows(view)).slice(0, 2), ['$newest', '$pier']);
        const after = await view.atRest(result(view, 'pier'));
        if (shows) {
          await takes(view, 'newest', place);
          assert.ok(after.y > y, `below the newest: ${y} ${after.y}`);
        } else assert.ok(Math.abs(after.y - y) <= 1, `from ${y} to ${after.y}`);
      }
    );
  });

  [
    ['the homeserver searches', []],
    ['the index searches', indexed],
  ].forEach(([who, world]) => {
    check(`${who}: Enter on the same words asks anew`, { at, world }, async (view) => {
      await opened(view, world);
      await search(view, bar(view));
      await counts(view, 11);
      await asksAgain(view, bar(view), 'first', 12);
      // Also from a slow homeserver the first answer shows from its top.
      await asksAgain(view, bar(view), 'second', 13, 2_500);
    });

    check(`${who}: closed and searched again, it asks anew`, { at, world }, async (view) => {
      await opened(view, world);
      await search(view, bar(view));
      await counts(view, 11);
      await view.button('Close the search').click();
      await countShown(view).waitFor({ state: 'detached' });
      await say(view, 'first');
      const asked = await asks(view);
      await search(view, bar(view));
      await counts(view, 12);
      assert.equal(await asks(view), asked + 1);
    });

    check(`${who}: the row under the pointer holds its place`, { at, world }, async (view) => {
      const { page } = view;
      await opened(view, world);
      await search(view, bar(view));
      await counts(view, 11);
      await say(view, 'first');
      await view.world('holdSearches');
      await search(view, bar(view));
      const row = page.getByTestId('search-result').nth(2);
      const id = await row.getAttribute('data-event-id');
      const pointed = page.locator(`[data-testid="search-result"][data-event-id="${id}"]`);
      await row.hover();
      const { y } = await view.atRest(pointed);
      await view.world('releaseSearches');
      await counts(view, 12);
      const after = await view.atRest(pointed);
      assert.ok(Math.abs(after.y - y) <= 1, `from ${y} to ${after.y}`);
    });

    check(`${who}: Back shows the list from memory`, { at, world }, async (view) => {
      const { page } = view;
      await opened(view, world);
      await search(view, bar(view));
      await counts(view, 11);
      const before = await rows(view);
      const asked = await asks(view);
      await view.openRoom('Attic');
      await view.message('Boxes are upstairs').waitFor();
      await say(view, 'first');
      await page.goBack();
      await counts(view, 11);
      await view.message('Trail note 260').waitFor();
      await page.waitForTimeout(500);
      assert.deepEqual(await rows(view), before);
      assert.equal(await asks(view), asked, 'nothing is asked by itself');
      // Started from there, it is asked.
      await search(view, bar(view));
      await counts(view, 12);
      assert.equal(await asks(view), asked + 1);
    });

    [
      { where: 'the full page of Home', path: '/home/search/', phone: false },
      {
        where: 'the full page of a space',
        path: `/${GUILD}/search/`,
        phone: false,
        more: [inGuild],
      },
      { where: 'the full page on a phone', path: '/home/search/', phone: true },
    ].forEach(({ where, path, phone, more = [] }) => {
      const place = `${path}?${inTrail}`;
      check(
        `${who}: ${where} asks anew`,
        { at: place, phone, world: [...world, ...more] },
        async (view) => {
          const { page } = view;
          await search(view, pageField(view));
          await counts(view, 11);
          await asksAgain(view, pageField(view), 'first', 12);
          // Left, and the same search started again.
          await page.evaluate(() => {
            window.location.hash = '#/home/!attic:example.org/';
          });
          await view.message('Boxes are upstairs').waitFor();
          await say(view, 'second');
          await page.evaluate((hash) => {
            window.location.hash = hash;
          }, `#${place}`);
          const asked = await asks(view);
          await search(view, pageField(view));
          await counts(view, 13);
          assert.equal(await asks(view), asked + 1);
        }
      );
    });
  });
});
