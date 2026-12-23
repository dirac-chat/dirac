// Searching in the whole app, on the mock backend: the bar in a room's header
// and its filters, the results beside the room and as a page on a phone, in
// encrypted rooms and others. Above all that results on the screen never
// disappear, empty or change places by themselves, whatever the searches do,
// and that what was typed is never lost.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const TRAIL = '!trail:example.org';
const HARBOR = '!harbor:example.org';
const GARDEN = '!garden:example.org';
const ADAS = '!ada:example.org';
const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const at = `/home/${TRAIL}`;

const words = (body) => ({
  t: 'message',
  eventType: 'm.room.message',
  content: { msgtype: 'm.text', body },
});

const field = (view) => view.page.getByRole('textbox', { name: 'Search messages', exact: true });
const column = (view) => view.page.getByTestId('search-column');
const pageField = (view) => view.page.getByPlaceholder('Search for keyword');
const rows = (view) => view.page.getByTestId('search-result');
const row = (view, id) => view.page.locator(`[data-testid="search-result"][data-event-id="${id}"]`);

/** Searches from the bar in the room's header; `where` names a scope of its menu. */
const search = async (view, text, where) => {
  await field(view).click();
  await field(view).fill(text);
  if (where) await view.choose(where);
  await view.page.keyboard.press('Enter');
};

/** The results shown, from top to bottom, by the IDs of their messages. */
const shown = (view) =>
  rows(view).evaluateAll((all) => all.map((one) => one.getAttribute('data-event-id').slice(1)));

const count = (view, text) => view.page.getByText(text, { exact: true }).waitFor();

/** The IDs of the trail's notes from one number down to another. */
const notes = (from, to) =>
  Array.from({ length: from - to + 1 }, (_, index) => `note-${from - index}`);

/** The searches the homeserver was asked for, by their words. */
const askedServer = async (view) =>
  (await view.asked('raw.request'))
    .filter(({ path }) => path.endsWith('/v3/search'))
    .map(({ body }) => body.search_categories.room_events);

/** Makes a room encrypted, and lets this device's index hold it. */
const encrypt = async (view, roomId) => {
  await view.world('change', roomId, { encrypted: true });
  await view.world('index', [roomId]);
  // Asked once in the first encrypted room that is open.
  if (roomId === TRAIL) await view.button('Keep off').click();
};

/** Watches every frame: whether a result shown goes, or the list is empty once it was not. */
const watch = (view) =>
  view.page.evaluate(() => {
    window.searchSeen = { gone: [], empty: 0 };
    const known = new Set();
    const look = () => {
      const now = new Set(
        [...document.querySelectorAll('[data-testid="search-result"]')].map((one) =>
          one.getAttribute('data-event-id')
        )
      );
      if (known.size > 0 && now.size === 0) window.searchSeen.empty += 1;
      known.forEach((id) => {
        if (!now.has(id) && !window.searchSeen.gone.includes(id)) window.searchSeen.gone.push(id);
      });
      now.forEach((id) => known.add(id));
      requestAnimationFrame(look);
    };
    look();
  });
const watched = async (view) => {
  // What else would come has had the time to.
  await view.page.waitForTimeout(200);
  const { gone, empty } = await view.page.evaluate(() => window.searchSeen);
  return { gone, empty };
};

/** Turns the list to its end. */
const toEnd = (view) => rows(view).last().scrollIntoViewIfNeeded();

/** Whether anything of `selector` reaches over the window's edge. */
const overEdge = (view, selector) =>
  view.page.evaluate((within) => {
    const wide = document.documentElement.clientWidth;
    return [...document.querySelectorAll(`${within}, ${within} *`)]
      .filter((one) => {
        const { width, height, left, right } = one.getBoundingClientRect();
        return width > 1 && height > 1 && (right > wide + 1 || left < -1);
      })
      .map((one) => `${one.tagName} ${one.textContent.slice(0, 30)}`);
  }, selector);

await mainViewSuite((check) => {
  // --- Results beside the room ------------------------------------------------

  check('by the keyboard: the newest first, more at the end, Escape', { at }, async (view) => {
    const { page } = view;
    await field(view).focus();
    await page.keyboard.type('note');
    await page.keyboard.press('Enter');
    await page.getByText('Results for "note"').waitFor();
    await rows(view).first().waitFor();
    assert.deepEqual((await shown(view)).slice(0, 20), notes(260, 241));
    await watch(view);
    // Each end brings the next ones below, and the count only goes up.
    await eventually(
      async () => {
        await toEnd(view);
        return row(view, '$note-200').count();
      },
      1,
      'more at each end'
    );
    const all = await shown(view);
    assert.deepEqual(all, notes(260, 261 - all.length));
    await count(view, `${all.length}+ results`);
    assert.deepEqual(await watched(view), { gone: [], empty: 0 });

    // Escape from the field closes its menu first, then the results.
    await field(view).click();
    await view.over.getByText('Search in', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await view.over.getByText('Search in', { exact: true }).waitFor({ state: 'detached' });
    assert.equal(await column(view).count(), 1);
    await page.keyboard.press('Escape');
    await column(view).waitFor({ state: 'detached' });
    await view.ready();
  });

  check('the keyboard goes on from the results of a search', { at }, async (view) => {
    const { page } = view;
    const focused = () =>
      page.evaluate(() => {
        const { activeElement: element } = document;
        const result = element.closest('[data-testid="search-result"]');
        return `${element.getAttribute('aria-label') ?? element.innerText.trim()} ${
          result?.getAttribute('data-event-id') ?? ''
        }`.trim();
      });
    await field(view).focus();
    await page.keyboard.type('note 7');
    await page.keyboard.press('Enter');
    await count(view, '11 results');
    assert.equal(await focused(), 'Search results');
    let steps = 0;
    while ((await focused()) !== 'Open $note-79' && steps < 8) {
      await page.keyboard.press('Tab');
      steps += 1;
    }
    assert.equal(await focused(), 'Open $note-79');
    await page.keyboard.press('Enter');
    await view.sees(view.message('Trail note 79'));

    // A letter typed still goes to the message box, and none is lost.
    await field(view).focus();
    await page.keyboard.press('Enter');
    await eventually(focused, 'Search results');
    await page.keyboard.type('hi');
    await eventually(() => view.composer.innerText(), 'hi');
    // Escape in the results closes them.
    await column(view).getByRole('button', { name: 'Open' }).first().focus();
    await page.keyboard.press('Escape');
    await column(view).waitFor({ state: 'detached' });
    await view.ready();
  });

  check('a late answer never takes the place of a later search', { at }, async (view) => {
    await view.world('holdSearch', 'note 7');
    await view.world('holdSearch', 'note 25');
    await search(view, 'note 7');
    await view.page.getByText('Searching…').waitFor();
    await search(view, 'note 25');
    await view.page.getByText('Results for "note 25"').waitFor();
    await view.world('answerSearch', 'note 25');
    await count(view, '11 results');
    const later = [...notes(259, 250), 'note-25'];
    assert.deepEqual(await shown(view), later);
    await watch(view);
    await view.world('answerSearch', 'note 7');
    await view.page.waitForTimeout(400);
    assert.deepEqual(await shown(view), later);
    assert.deepEqual(await watched(view), { gone: [], empty: 0 });
    assert.equal(await field(view).inputValue(), 'note 25');
  });

  check('results stay while the next search is under way', { at }, async (view) => {
    await search(view, 'note 7');
    await count(view, '11 results');
    await watch(view);
    await view.world('holdSearch', 'note 25');
    await search(view, 'note 25');
    await view.page.waitForTimeout(400);
    assert.equal((await shown(view)).length, 11);
    assert.deepEqual(await watched(view), { gone: [], empty: 0 });
    await view.page.locator('[data-testid="search-results"][aria-busy="true"]').waitFor();
    await view.world('answerSearch', 'note 25');
    await row(view, '$note-259').waitFor();
    assert.equal(await row(view, '$note-79').count(), 0);
  });

  check('a deleted result goes, an edited one changes in place', { at }, async (view) => {
    await search(view, 'note 7');
    await count(view, '11 results');
    await view.world('patch', TRAIL, '$note-78', { body: { t: 'redacted' }, reactions: [] });
    await count(view, '10 results');
    const left = ['note-79', ...notes(77, 70), 'note-7'];
    assert.deepEqual(await shown(view), left);
    await watch(view);
    await view.world('patch', TRAIL, '$note-76', { edited: true, body: words('Quite another') });
    await row(view, '$note-76').getByText('Quite another').waitFor();
    assert.deepEqual(await shown(view), left);
    assert.deepEqual(await watched(view), { gone: [], empty: 0 });
  });

  check('what an old answer brings of a deleted message never shows', { at }, async (view) => {
    await search(view, 'note 7');
    await count(view, '11 results');
    await view.world('holdSearch', 'note 25');
    await search(view, 'note 25');
    await eventually(async () => (await askedServer(view)).length, 2);
    // Found, and deleted before the homeserver has said so.
    await view.world('patch', TRAIL, '$note-255', { body: { t: 'redacted' }, reactions: [] });
    await view.world('answerSearch', 'note 25');
    await count(view, '10 results');
    assert.equal(await row(view, '$note-255').count(), 0);
  });

  check('a room that is left takes its results with it, no others', { at }, async (view) => {
    await search(view, 'the', 'All of Home');
    await row(view, '$seeds').waitFor();
    const before = await shown(view);
    await view.world('change', GARDEN, { membership: 'left' });
    await row(view, '$seeds').waitFor({ state: 'detached' });
    assert.deepEqual(
      await shown(view),
      before.filter((id) => id !== 'seeds')
    );
    // Only missing from the list of rooms, a room was not left.
    await watch(view);
    await view.world('forget', HARBOR);
    await view.page.waitForTimeout(400);
    assert.deepEqual((await watched(view)).gone, []);
  });

  check('a room left and joined again has its results again', { at }, async (view) => {
    await search(view, 'the', 'All of Home');
    await row(view, '$seeds').waitFor();
    const before = await shown(view);
    await view.world('change', GARDEN, { membership: 'left' });
    await row(view, '$seeds').waitFor({ state: 'detached' });
    await view.world('change', GARDEN, { membership: 'joined' });
    await eventually(() => shown(view), before);
  });

  check('encrypted rooms and others are one list, the newest first', { at }, async (view) => {
    await encrypt(view, GARDEN);
    await search(view, 'the', 'All of Home');
    await row(view, '$seeds').waitFor();
    await row(view, '$pier').waitFor();
    const events = await Promise.all(
      [HARBOR, GARDEN, '!ledger:example.org'].map((roomId) => view.world('eventsOf', roomId))
    );
    const times = new Map(events.flat().map(({ id, ts }) => [id.slice(1), ts]));
    const list = await shown(view);
    assert.deepEqual(
      list,
      [...list].sort((a, b) => times.get(b) - times.get(a))
    );
    // The homeserver is not asked about what it cannot read.
    const [asked] = await askedServer(view);
    assert.ok(asked.filter.rooms.includes(HARBOR));
    assert.ok(!asked.filter.rooms.includes(GARDEN));
    const [indexed] = await view.asked('search.messages');
    assert.deepEqual(indexed.rooms, [GARDEN]);
    // Rooms this device does not hold are said to be left out.
    await view.world('index', []);
    await view.page.getByText('1 encrypted room is not indexed on this device.').waitFor();
  });

  check('results of the index stay when it is read again, or cannot be', { at }, async (view) => {
    await encrypt(view, TRAIL);
    await search(view, 'note 7');
    await count(view, '11 results');
    await watch(view);
    await view.world('push', TRAIL, { id: '$late', sender: ADA, text: 'A late note 7' });
    await view.world('indexMoved');
    await count(view, '12 results');
    assert.equal((await shown(view))[0], 'late');
    await view.world('refuse', 'search.messages');
    await view.world('indexMoved');
    await view.page.getByText('Some results may be missing.').waitFor();
    assert.equal((await shown(view)).length, 12);
    await view.world('allow', 'search.messages');
    await view.world('push', TRAIL, { id: '$later', sender: BRAM, text: 'A later note 7' });
    await view.button('Retry').click();
    await count(view, '13 results');
    await view.page.getByText('Some results may be missing.').waitFor({ state: 'detached' });
    assert.deepEqual(await watched(view), { gone: [], empty: 0 });
  });

  check('what this device found does not wait for the homeserver', { at }, async (view) => {
    await encrypt(view, TRAIL);
    // Whoever left long ago is unknown here: the homeserver is asked for the name.
    await view.world('push', TRAIL, {
      id: '$far',
      sender: '@faraway:example.org',
      text: 'A distant note 7',
    });
    await view.world('hold', 'raw.request');
    const asked = Date.now();
    await search(view, 'note 7');
    await row(view, '$far').waitFor();
    assert.ok(Date.now() - asked < 6_000);
    await count(view, '12 results');
    await row(view, '$far').getByText('faraway', { exact: true }).waitFor();
    await row(view, '$note-79').getByText('Ada Quill').waitFor();
    await view.world('release', 'raw.request');
  });

  check('results that come in between leave those shown as they are', { at }, async (view) => {
    const { page } = view;
    const now = await page.evaluate(() => window.world.now);
    await view.world('history', HARBOR, [
      ...Array.from({ length: 30 }, (_, index) => ({
        id: `$quay-${index}`,
        sender: ADA,
        text: `Quay note ${index}`,
        ts: now - (30 - index) * 2.3 * 3_600_000,
      })),
    ]);
    await encrypt(view, TRAIL);
    await view.world('hold', 'raw.request');
    await search(view, 'note', 'All of Home');
    await row(view, '$note-252').waitFor();
    assert.equal((await shown(view)).filter((id) => id.startsWith('quay')).length, 0);
    await row(view, '$note-252').getByRole('button', { name: 'Open' }).focus();
    await page.evaluate(() => {
      window.parts = new Set(
        document.querySelectorAll('[data-testid="search-result"], [data-testid="search-result"] *')
      );
    });

    // The homeserver answers late: its results take their places among them.
    await view.world('release', 'raw.request');
    await row(view, '$quay-29').waitFor();
    const list = await shown(view);
    const between = list.slice(0, list.indexOf('note-252'));
    assert.ok(between.some((id) => id.startsWith('quay')));
    assert.deepEqual(
      list.filter((id) => id.startsWith('note')),
      notes(260, 261 - list.filter((id) => id.startsWith('note')).length)
    );
    const [gone, focused] = await page.evaluate(() => [
      [...window.parts].filter((part) => !part.isConnected).length,
      document.activeElement.closest('[data-event-id]:not(button)')?.getAttribute('data-event-id'),
    ]);
    assert.equal(gone, 0, 'parts of results drawn anew');
    assert.equal(focused, '$note-252');
    // Each room is named once above its results in a row.
    const changes = list.filter((id, index) => id[0] !== list[index - 1]?.[0]).length;
    const named = column(view).getByText(/^(Trail Notes|Harbor Plans)$/);
    assert.equal(await named.count(), changes);
  });

  check('a result in another room and back: the same list, at its place', { at }, async (view) => {
    const { page } = view;
    await search(view, 'the', 'Every room');
    await row(view, '$warp').waitFor();
    const before = await shown(view);
    await watch(view);
    await row(view, '$warp').getByRole('button', { name: 'Open' }).click();
    await view.sees(view.message('The warp is set'));
    assert.deepEqual(await shown(view), before);
    assert.equal(await field(view).inputValue(), 'the');
    await page.goBack();
    await view.message('Trail note 260').waitFor();
    assert.deepEqual(await shown(view), before);
    assert.equal(await field(view).inputValue(), 'the');
    assert.deepEqual(await watched(view), { gone: [], empty: 0 });
  });

  check('a search that was closed leaves nothing to the next one', { at }, async (view) => {
    await search(view, 'note 7');
    await count(view, '11 results');
    await view.button('Close the search').click();
    await column(view).waitFor({ state: 'detached' });
    await view.world('holdSearch', 'note 25');
    await search(view, 'note 25');
    await count(view, 'Searching…');
    assert.deepEqual(await shown(view), []);
    await view.world('answerSearch', 'note 25');
    await count(view, '11 results');
    // Asked for once more, the first is there as it was, with nothing asked.
    await view.button('Close the search').click();
    await column(view).waitFor({ state: 'detached' });
    await view.world('holdSearch', 'note 7');
    await search(view, 'note 7');
    await count(view, '11 results');
    assert.deepEqual(await shown(view), [...notes(79, 70), 'note-7']);
  });

  check('a window too narrow for both keeps the search for later', { at }, async (view) => {
    const { page } = view;
    await search(view, 'note');
    await row(view, '$note-241').waitFor();
    await row(view, '$note-245').scrollIntoViewIfNeeded();
    // The place is remembered once the wheel has rested.
    await page.waitForTimeout(500);
    const place = await row(view, '$note-245').boundingBox();
    await page.setViewportSize({ width: 700, height: 800 });
    await column(view).waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 1280, height: 800 });
    await row(view, '$note-245').waitFor();
    await eventually(
      async () => Math.abs((await row(view, '$note-245').boundingBox()).y - place.y) < 3,
      true
    );
  });

  // --- What is typed ----------------------------------------------------------

  check('words not sent yet stay when a filter or the order changes', { at }, async (view) => {
    const { page } = view;
    await search(view, 'note 7');
    await count(view, '11 results');
    await field(view).click();
    await field(view).fill('note 25 and more');
    await view.choose('Mentions you');
    await count(view, 'No results');
    assert.equal(await field(view).inputValue(), 'note 25 and more');
    await view.choose('Mentions you');
    await count(view, '11 results');
    await page.keyboard.press('Escape');
    await column(view).getByRole('button', { name: 'Newest' }).click();
    await view.choose('Relevance');
    await column(view).getByRole('button', { name: 'Relevance' }).waitFor();
    assert.equal(await field(view).inputValue(), 'note 25 and more');

    // Sent, they are the search; without others typed the bar follows it.
    await field(view).fill('note 25');
    await field(view).press('Enter');
    await row(view, '$note-259').waitFor();
    await view.button('Close the search').click();
    await eventually(() => field(view).inputValue(), '');
  });

  check('half typed words outlast a narrow window and another room', { at }, async (view) => {
    const { page } = view;
    await field(view).click();
    await field(view).fill('half ty');
    await view.choose('Mentions you');
    await page.setViewportSize({ width: 820, height: 800 });
    await field(view).waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 1280, height: 800 });
    await field(view).waitFor();
    assert.equal(await field(view).inputValue(), 'half ty');

    // They are this room's: another has its own, and none of these.
    await view.openRoom('Harbor Plans');
    await view.sees(view.message('See you at the pier'));
    assert.equal(await field(view).inputValue(), '');
    await view.openRoom('Trail Notes');
    await view.sees(view.message('Trail note 260'));
    assert.equal(await field(view).inputValue(), 'half ty');

    // What was chosen beside them is still there too, until both are sent.
    await field(view).press('Enter');
    await count(view, 'No results');
    assert.match(page.url(), /mentionedUser=true/);
    await view.button('Close the search').click();
    await column(view).waitFor({ state: 'detached' });
    await view.openRoom('Harbor Plans');
    await view.sees(view.message('See you at the pier'));
    await view.openRoom('Trail Notes');
    await view.sees(view.message('Trail note 260'));
    assert.equal(await field(view).inputValue(), '');
  });

  check(
    'half typed words outlast a turned tablet on the page',
    { at: '/home/search?term=note' },
    async (view) => {
      const { page } = view;
      await row(view, '$note-245').waitFor();
      await pageField(view).fill('half ty');
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        await row(view, '$note-245').waitFor();
        await page.waitForTimeout(150);
        assert.equal(await pageField(view).inputValue(), 'half ty', `${width}`);
      }
      // Cleared, the field is empty, and stays so.
      await view.button('Clear').click();
      await page.getByText('Search Messages', { exact: true }).waitFor();
      assert.equal(await pageField(view).inputValue(), '');
      await page.setViewportSize({ width: 390, height: 800 });
      await page.waitForTimeout(300);
      assert.equal(await pageField(view).inputValue(), '');
    }
  );

  check(
    'the keys of an input method send and close nothing',
    { at, chromium: 'words that are being composed' },
    async (view) => {
      const { page } = view;
      const session = await view.context.newCDPSession(page);
      const compose = (text) =>
        session.send('Input.imeSetComposition', {
          text,
          selectionStart: text.length,
          selectionEnd: text.length,
        });
      await view.world('push', TRAIL, { id: '$tokyo', sender: ADA, text: '東京 is far' });
      await field(view).click();
      const menu = view.over.getByText('Search in', { exact: true });
      await menu.waitFor();
      await compose('とうきょう');
      for (const key of ['ArrowDown', 'Escape', 'Enter']) {
        await page.keyboard.press(key);
        await page.waitForTimeout(100);
        assert.equal(await menu.count(), 1, key);
        assert.equal(await column(view).count(), 0, key);
        assert.equal(await field(view).evaluate((one) => one === document.activeElement), true);
      }
      await field(view).fill('');
      await session.send('Input.insertText', { text: '東京' });
      await page.keyboard.press('Enter');
      await count(view, '1 result');
      assert.deepEqual(await shown(view), ['tokyo']);
    }
  );

  // --- What is asked ----------------------------------------------------------

  check('the same words sent again find what came since', { at }, async (view) => {
    const { page } = view;
    await search(view, 'note 7');
    await count(view, '11 results');
    await watch(view);
    await view.world('push', TRAIL, { id: '$since', sender: ADA, text: 'Since then: note 7' });
    await field(view).press('Enter');
    await count(view, '12 results');
    assert.deepEqual(await shown(view), ['since', ...notes(79, 70), 'note-7']);
    assert.deepEqual(await watched(view), { gone: [], empty: 0 });

    // The page of a search does the same.
    await column(view).getByRole('button', { name: 'Open the full search' }).click();
    await pageField(view).waitFor();
    await view.world('push', TRAIL, { id: '$then', sender: ADA, text: 'And then note 7' });
    await pageField(view).press('Enter');
    await count(view, '13 results');
    await page.goBack();
    await field(view).waitFor();
  });

  check('odd words are asked for just as they were typed', { at }, async (view) => {
    const odd = [
      '"high tide" & <b>50%</b> #1+1=2?',
      '東京 العربية עברית Ünïcödé',
      '👩‍👩‍👧 (a|b)* \\d $& [x]',
      'w'.repeat(500),
    ];
    for (const [index, text] of odd.entries()) {
      await view.world('push', TRAIL, { id: `$odd-${index}`, sender: ADA, text: `So: ${text}.` });
      await search(view, text);
      await row(view, `$odd-${index}`).waitFor();
      const [asked] = (await askedServer(view)).slice(-1);
      assert.equal(asked.search_term, text);
      assert.equal(await field(view).inputValue(), text);
      assert.ok((await row(view, `$odd-${index}`).innerText()).includes(text));
      // The address holds them too: the page opened again finds the same.
      if (index === 0) {
        const kept = new URLSearchParams(view.page.url().split('?')[1]).get('term');
        assert.equal(kept, text);
      }
    }
    assert.deepEqual(await overEdge(view, '[data-testid="search-column"]'), []);
    // The title is cut before the buttons beside it.
    const title = column(view).getByText(`Results for "${odd[3]}"`);
    const runsOver = await title.evaluate(
      (one) => one.scrollWidth > one.clientWidth && getComputedStyle(one).overflowX === 'visible'
    );
    assert.equal(runsOver, false, 'the title runs over the buttons');
  });

  check('a person and an order chosen in the menu, by the keyboard', { at }, async (view) => {
    const { page, over } = view;
    await field(view).focus();
    await page.keyboard.type('note 7');
    const from = over.getByRole('button', { name: 'From a person' });
    await from.focus();
    await page.keyboard.press('Enter');
    const people = over.getByRole('textbox', { name: 'From a person' });
    await eventually(() => people.evaluate((box) => box === document.activeElement), true);
    await page.keyboard.type('bram');
    await over.getByRole('checkbox', { name: /Bram Tenfold/ }).waitFor();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await field(view).focus();
    await page.keyboard.press('Enter');
    await rows(view).first().waitFor();
    await count(view, '3 results');
    assert.deepEqual(await shown(view), ['note-77', 'note-74', 'note-71']);
    const [asked] = await askedServer(view);
    assert.deepEqual(asked.filter.senders, [BRAM]);
    // Off again beside the results.
    await column(view)
      .getByRole('button', { name: /^Filters/ })
      .click();
    const filters = over.getByTestId('side-search-filters');
    await filters.getByRole('button', { name: /Bram Tenfold/ }).click();
    await filters.getByRole('button', { name: 'Done' }).click();
    await count(view, '11 results');

    await column(view).getByRole('button', { name: 'Newest' }).click();
    await view.choose('Relevance');
    await column(view).getByRole('button', { name: 'Relevance' }).waitFor();
    await eventually(async () => (await askedServer(view)).at(-1).order_by, 'rank');
  });

  check('all filters: a kind, a site, a reaction and dates', { at }, async (view) => {
    const { page, over } = view;
    const image = {
      t: 'message',
      eventType: 'm.room.message',
      content: { msgtype: 'm.image', body: 'Trail note 75.png', url: 'mxc://example.org/75' },
    };
    const liked = [{ key: '👍', senders: [{ userId: ADA, ts: 0, pending: false }] }];
    await view.world('patch', TRAIL, '$note-75', { body: image });
    await view.world('patch', TRAIL, '$note-76', { reactions: liked });
    await view.world('patch', TRAIL, '$note-77', {
      body: words('Trail note 77: https://charts.example.org/tides'),
    });
    await search(view, 'note 7');
    await count(view, '11 results');
    await column(view)
      .getByRole('button', { name: /^Filters/ })
      .click();
    const filters = over.getByTestId('side-search-filters');
    const box = over.getByTestId('search-pick');
    const open = (name) => filters.getByRole('button', { name, exact: true }).click();
    const holds = (ids) => eventually(() => shown(view), ids);
    /** Takes a filter off again: all are there as before. */
    const off = async (name) => {
      await filters.getByRole('button', { name }).click();
      await holds([...notes(79, 70), 'note-7']);
    };

    await open('Has a picture, file, link…');
    await box.getByRole('checkbox', { name: 'Picture' }).click();
    await page.keyboard.press('Escape');
    await holds(['note-75']);
    await off(/^Remove .*Picture/i);

    await open('Links to a site');
    await box.getByRole('textbox').fill('charts.example.org');
    await box.getByRole('checkbox', { name: /charts\.example\.org/ }).click();
    await page.keyboard.press('Escape');
    await holds(['note-77']);
    await off(/charts\.example\.org/);

    await open('Reactions');
    await box.getByRole('textbox', { name: 'Emoji' }).fill('thumbsup');
    await box.getByRole('checkbox').first().click();
    await box.getByRole('button', { name: 'Add' }).click();
    await holds(['note-76']);
    // Read out with its emoji, which else is only seen.
    await off(/^Remove :\S+: by anyone$/);

    // Both moments count: from the one to the other.
    const events = await view.world('eventsOf', TRAIL);
    const moment = (id) =>
      new Date(events.find((event) => event.eventId === id).ts).toISOString().slice(0, 16);
    const date = async (name, id) => {
      await open(name);
      await box.getByLabel(name).fill(moment(id));
      await box.getByRole('button', { name: 'Save' }).click();
    };
    await date('After a date', '$note-73');
    await holds(notes(79, 73));
    await date('Before a date', '$note-76');
    await holds(notes(76, 73));
  });

  check('a click in the field shows its menu again after Escape', { at }, async (view) => {
    const menu = view.over.getByText('Search in', { exact: true });
    await field(view).click();
    await menu.waitFor();
    await view.page.keyboard.type('note');
    await view.page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    await field(view).click();
    await menu.waitFor();
    assert.equal(await field(view).inputValue(), 'note');
    // A click beside it closes it, and leaves the words.
    await view.message('Trail note 260').click();
    await menu.waitFor({ state: 'detached' });
    assert.equal(await field(view).inputValue(), 'note');
  });

  check('nothing found is said, with a way on', { at }, async (view) => {
    await search(view, 'no such words');
    await view.page.getByText('Nothing matched "no such words"').waitFor();
    await count(view, 'No results');
    await view.button('Change filters').click();
    const filters = view.over.getByTestId('side-search-filters');
    await filters.waitFor();
    // The room it was held to is taken off, and other rooms are searched.
    await filters.getByRole('button', { name: /Trail Notes/ }).click();
    await filters.getByRole('button', { name: 'Done' }).click();
    await eventually(
      async () => (await askedServer(view)).at(-1).filter.rooms.includes(HARBOR),
      true
    );
  });

  check('a refused search does not say that nothing was found', { at }, async (view) => {
    const { page } = view;
    const nothing = page.getByText(/^Nothing matched|^No results$/);
    const missing = page.getByText('Some results may be missing.');
    await view.hear('Trail note 260');
    await view.world('refuseSearch', 'note 7');
    await search(view, 'note 7');
    await count(view, 'Searching…');
    await missing.waitFor();
    await count(view, 'No answer');
    assert.equal(await nothing.count(), 0);
    await view.saidOnce('No answer');
    // Asked again it searches, and finds what there is.
    await view.world('allowSearch', 'note 7');
    await view.world('holdSearch', 'note 7');
    await view.button('Retry').click();
    await count(view, 'Searching…');
    assert.equal(await nothing.count(), 0);
    await view.world('answerSearch', 'note 7');
    await count(view, '11 results');
    await missing.waitFor({ state: 'detached' });

    // This device has none, and the homeserver does not say.
    await view.world('refuse', 'raw.request');
    await encrypt(view, GARDEN);
    await search(view, 'no such', 'All of Home');
    await missing.waitFor();
    await count(view, 'No results so far');
    assert.equal(await nothing.count(), 0);
  });

  check(
    'a search from a direct chat on a phone stays with it',
    { at: `/home/${ADAS}`, phone: true },
    async (view) => {
      const { page } = view;
      await view.message('Hello Robin').waitFor();
      await page.getByRole('button', { name: 'Search in this room' }).tap();
      await pageField(view).fill('o');
      await page.keyboard.press('Enter');
      await row(view, '$hello').waitFor();
      assert.deepEqual(await shown(view), ['hello']);
      assert.deepEqual(
        (await askedServer(view)).map(({ filter }) => filter.rooms),
        [[ADAS]]
      );
      // The filter is there to be taken off, and then every room is searched.
      await page.getByRole('button', { name: /^Filters/ }).tap();
      await page.getByRole('button', { name: 'Remove Ada Quill' }).tap();
      await page.getByRole('button', { name: 'Done' }).tap();
      await row(view, '$pier').waitFor({ state: 'attached' });
      assert.equal(await row(view, '$hello').count(), 0);
    }
  );

  check('the only room of a search is left: no others come', { at }, async (view) => {
    const { page, over } = view;
    await field(view).click();
    await field(view).fill('the');
    await view.choose('All of Home');
    await over.getByRole('button', { name: 'In rooms' }).click();
    await over.getByRole('checkbox', { name: /Garden Club/ }).click();
    await page.keyboard.press('Escape');
    await field(view).press('Enter');
    await row(view, '$seeds').waitFor();
    await view.world('change', GARDEN, { membership: 'left' });
    await view.world('forget', GARDEN);
    await row(view, '$seeds').waitFor({ state: 'detached' });
    await page.waitForTimeout(400);
    assert.deepEqual(await shown(view), []);
    assert.equal((await askedServer(view)).length, 1);
    await page.getByText('Nothing matched "the"').waitFor();
  });

  check('someone ignored has no results', { at }, async (view) => {
    await search(view, 'note 7');
    await count(view, '11 results');
    await view.world('setAccountData', 'm.ignored_user_list', { ignored_users: { [BRAM]: {} } });
    await count(view, '8 results');
    assert.deepEqual((await askedServer(view)).at(-1).filter.not_senders, [BRAM]);
    assert.ok(!(await column(view).innerText()).includes('Bram Tenfold'));
  });

  check('a screen reader hears the number of results once', { at }, async (view) => {
    await view.hear('Trail note 260');
    await search(view, 'note 7');
    await view.saidOnce('11 results');
    // Each result's button tells whose message it opens, and from when.
    const open = row(view, '$note-79').getByRole('button', { name: 'Open', exact: true });
    const described = await open.evaluate(
      (button) => document.getElementById(button.getAttribute('aria-describedby') ?? '')?.innerText
    );
    assert.match(described ?? '', /^Ada Quill\s+5 May 2031 10:00 PM$/);
    await search(view, 'nothing like it');
    await view.saidOnce('No results');
  });

  // --- The page of a phone ----------------------------------------------------

  check(
    'on a phone: a search, a result, and back to its place',
    { at: '/home/search', phone: true },
    async (view) => {
      const { page } = view;
      await pageField(view).tap();
      await pageField(view).fill('note');
      await page.keyboard.press('Enter');
      await row(view, '$note-245').waitFor();
      // The keyboard goes, for the results to be seen.
      assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
      await row(view, '$note-245').scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);
      const { y } = await row(view, '$note-245').boundingBox();
      await row(view, '$note-245').getByRole('button', { name: 'Open' }).tap();
      await view.sees(view.message('Trail note 245'));
      await page.goBack();
      await row(view, '$note-245').waitFor();
      await eventually(
        async () => Math.abs((await row(view, '$note-245').boundingBox()).y - y) < 3,
        true
      );
      assert.equal(await pageField(view).inputValue(), 'note');
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'BODY');

      // New words are a search of their own; the one before is a step back.
      await pageField(view).fill('note 7');
      await page.keyboard.press('Enter');
      await count(view, '11 results');
      await page.goBack();
      await row(view, '$note-245').waitFor();
      assert.equal(await pageField(view).inputValue(), 'note');
    }
  );

  // --- How it looks -----------------------------------------------------------

  for (const theme of ['light', 'dark']) {
    check(
      `results stay within the window at every width, ${theme}`,
      { at, settings: { useSystemTheme: false, themeId: `${theme}-theme` } },
      async (view) => {
        const { page } = view;
        const long = 'Wickerwork'.repeat(30);
        await view.world('push', TRAIL, {
          id: '$wide',
          sender: ADA,
          text: `${long} https://example.org/${long} סוף note 7`,
        });
        await search(view, 'note 7');
        await count(view, '12 results');
        for (const width of [1920, 1440, 1280, 1100]) {
          await page.setViewportSize({ width, height: 800 });
          await page.waitForTimeout(150);
          assert.deepEqual(await overEdge(view, '[data-testid="search-column"]'), [], `${width}`);
          assert.deepEqual(await overEdge(view, '[data-testid="header-search-bar"]'), []);
        }
        // The same search as a page.
        await column(view).getByRole('button', { name: 'Open the full search' }).click();
        await pageField(view).waitFor();
        assert.equal(await pageField(view).inputValue(), 'note 7');
        for (const width of [1920, 1280, 768, 390, 320]) {
          await page.setViewportSize({ width, height: 800 });
          await row(view, '$wide').waitFor();
          await page.waitForTimeout(150);
          assert.deepEqual(await overEdge(view, '[data-testid="search-results"]'), [], `${width}`);
          assert.deepEqual(await overEdge(view, '[data-testid="search-page-controls"]'), []);
        }
      }
    );
  }
});
