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
const pageField = (view) => view.page.getByPlaceholder('Search for keyword');

/** The search is asked once more; its rows stay where they are, and what is new joins them above. */
const asksAgain = async (view, field, id, count) => {
  const before = await rows(view);
  const asked = await asks(view);
  await say(view, id);
  await view.world('holdSearches');
  await search(view, field);
  await eventually(() => asks(view), asked + 1, 'asked once more');
  assert.deepEqual(await rows(view), before, 'the rows stay while it is asked');
  await counts(view, count - 1);
  const top = view.page.locator(`[data-testid="search-result"][data-event-id="${before[0]}"]`);
  const { y } = await view.atRest(top);
  await view.world('releaseSearches');
  await counts(view, count);
  const after = await view.atRest(top);
  assert.ok(Math.abs(after.y - y) <= 1, `the rows on screen stay: from ${y} to ${after.y}`);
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

  [
    ['the homeserver searches', []],
    ['the index searches', indexed],
  ].forEach(([who, world]) => {
    check(`${who}: Enter on the same words asks anew`, { at, world }, async (view) => {
      await opened(view, world);
      await search(view, bar(view));
      await counts(view, 11);
      await asksAgain(view, bar(view), 'first', 12);
      await asksAgain(view, bar(view), 'second', 13);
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
