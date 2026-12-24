// The Notifications page of the whole app, on the mock backend: a group for
// each room, what a new message moves and what not, opening a message by mouse
// and keyboard, marking as read, further pages, and what the page says when
// nothing is new, nothing is known yet, or nobody can say.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { tooNearLines } from './support/listMeasure.mjs';
import { unevenButtons } from './support/unevenButtons.mjs';

const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const DOV = '@dov:example.org';
const ATTIC = '!attic:example.org';
const GARDEN = '!garden:example.org';
const HARBOR = '!harbor:example.org';
const LEDGER = '!ledger:example.org';
const TRAIL = '!trail:example.org';
const AT = '/home/notifications/';
const PHONE = { viewport: { width: 390, height: 780 } };

const GARDEN_ROWS = ['Rain is due tonight', 'Beans go in first'];
const LEDGER_ROWS = ['Robin Vale, please sign', 'The audit is done'];
/** The homeserver's list as it is at first, the rooms mixed. */
const LISTED = [
  { roomId: GARDEN, id: '$rain' },
  { roomId: LEDGER, id: '$sign' },
  { roomId: GARDEN, id: '$beans' },
  { roomId: LEDGER, id: '$audit' },
];
const RAIN = 'Open: Bram Tenfold, Garden Club';
const BEANS = 'Open: Cleo Marsh, Garden Club';
const SIGN = 'Open: Ada Quill, Ledger';
const AUDIT = 'Open: Bram Tenfold, Ledger';

const pageOf = (view) => view.page.getByTestId('inbox-notifications');
const row = (view, id) =>
  pageOf(view).locator(`[data-testid="search-result"][data-event-id="${id}"]`);
const group = (view, roomId) =>
  pageOf(view).locator(`[data-testid="search-result-group"][data-room-id="${roomId}"]`);
const waiting = (view) => view.page.getByTestId('notifications-loading');
const says = (view, text) => pageOf(view).getByText(text, { exact: true });

/** The rooms of the page from top to bottom, each with its messages. */
const listed = (view) =>
  pageOf(view)
    .locator('[data-testid="search-result-group"]')
    .evaluateAll((groups) =>
      groups.map((one) => [
        one.querySelector('header p').textContent,
        ...[...one.querySelectorAll('[data-testid="search-result"]')].map((message) =>
          message.innerText.split('\n').at(-1)
        ),
      ])
    );
const lists = (view, ...groups) => eventually(() => listed(view), groups, 'the page');

/** Opens the page from the list, with the homeserver's list as given. */
const open = async (view, pages = [LISTED], here = []) => {
  await view.link('Notifications').waitFor();
  await view.world('setNotified', pages, here);
  await view.link('Notifications').click();
  await pageOf(view).waitFor();
};
/** Who writes to a room, and the room counts it. */
const write = async (view, roomId, event, unread) => {
  await view.world('push', roomId, event);
  await view.world('unread', roomId, unread);
};
const top = (locator) => locator.evaluate((one) => Math.round(one.getBoundingClientRect().top));

await mainViewSuite((check) => {
  check('every room stands once, with all that is new in it', {}, async (view) => {
    const { page } = view;
    await open(view);
    await lists(view, ['Garden Club', ...GARDEN_ROWS], ['Ledger', ...LEDGER_ROWS]);
    await view.askedFor('notifications.list', { limit: 30, onlyHighlights: false });
    await page.getByRole('heading', { name: 'Notifications', level: 1 }).waitFor();

    // Anywhere on a message opens its room there, and reads it.
    const box = await row(view, '$audit').boundingBox();
    await page.mouse.click(box.x + box.width - 30, box.y + box.height / 2);
    await eventually(() => view.title.innerText(), 'Ledger');
    assert.ok(decodeURIComponent(page.url()).includes('$audit'), page.url());
    // Read there, it is gone from the page that Back leads to.
    await view.world('unread', LEDGER, {});
    await view.world('change', LEDGER, {}, { fullyReadEventId: '$sign' });
    await page.goBack();
    await lists(view, ['Garden Club', ...GARDEN_ROWS]);

    await row(view, '$beans').getByText('Beans go in first').click();
    await eventually(() => view.title.innerText(), 'Garden Club');
  });

  check('a reply in a thread opens in it', {}, async (view) => {
    const { page } = view;
    await view.link('Notifications').waitFor();
    const content = {
      msgtype: 'm.text',
      body: 'Compost first',
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: '$seeds',
        'm.in_reply_to': { event_id: '$seeds' },
      },
    };
    const body = { t: 'message', eventType: 'm.room.message', content };
    await write(
      view,
      GARDEN,
      { id: '$compost', sender: ADA, body, threadRoot: '$seeds' },
      { messages: 3 }
    );
    await open(view, [[{ roomId: GARDEN, id: '$compost' }]]);
    const reply = row(view, '$compost');
    const place = () => {
      const [path, query] = new URL(page.url()).hash.split('?');
      return [decodeURIComponent(path).split('/')[3], new URLSearchParams(query).get('thread')];
    };
    // What it answers has a click of its own, by its mark and by its words.
    const quoted = [
      reply.getByRole('button', { name: 'Thread', exact: true }),
      reply.getByRole('button', { name: /The seeds arrived/ }),
    ];
    for (const button of quoted) {
      await button.click();
      await eventually(place, ['$seeds', null]);
      await page.goBack();
      await reply.waitFor();
    }
    await reply.getByText('Compost first').click();
    await eventually(place, ['$compost', '$seeds']);
  });

  // Low enough for the list to scroll: a list that fits has no room to hold a row.
  const low = { viewport: { width: 1280, height: 420 } };
  check('what comes while someone reads moves nothing', { screen: low }, async (view) => {
    const { page } = view;
    await open(view);
    // The row first in sight is the one that is held.
    const first = row(view, '$rain');
    await first.hover();
    const kept = await first.evaluateHandle((element) => element);
    const place = await top(first);

    // Into its own room, which stays where it is.
    await write(view, LEDGER, { id: '$stamp', sender: BRAM, text: 'Stamps too' }, { messages: 5 });
    // Of a room that was not there, which goes to the top.
    await write(view, ATTIC, { id: '$roof', sender: DOV, text: 'The roof leaks' }, { messages: 1 });
    await view.world(
      'setNotified',
      [LISTED],
      [
        { roomId: ATTIC, id: '$roof' },
        { roomId: LEDGER, id: '$stamp' },
      ]
    );
    await view.world('unread', LEDGER, { messages: 6 });
    await lists(
      view,
      ['Attic', 'The roof leaks'],
      ['Garden Club', ...GARDEN_ROWS],
      ['Ledger', 'Stamps too', ...LEDGER_ROWS]
    );
    assert.equal(await kept.evaluate((element) => element.isConnected), true, 'the same row');
    assert.ok(Math.abs((await top(first)) - place) <= 1, 'the row stays under the pointer');
    // The homeserver is not asked again for it.
    assert.equal((await view.asked('notifications.list')).length, 1);

    // The user asks for it: the newest room is on top again.
    await view.button('Refresh').click();
    await lists(
      view,
      ['Attic', 'The roof leaks'],
      ['Ledger', 'Stamps too', ...LEDGER_ROWS],
      ['Garden Club', ...GARDEN_ROWS]
    );
    assert.equal((await view.asked('notifications.list')).length, 2);
    await page.mouse.move(700, 5);
  });

  check(
    'a row leaves when it is read, deleted or its room left, and else stays',
    {},
    async (view) => {
      await open(view);
      await lists(view, ['Garden Club', ...GARDEN_ROWS], ['Ledger', ...LEDGER_ROWS]);
      // While the answers are on their way everything stands.
      await view.world('hold', 'notifications.stillUnread');
      await view.world('hold', 'notifications.local');
      await view.world('patch', GARDEN, '$beans', { body: { t: 'redacted' } });
      await view.world('unread', GARDEN, { messages: 1 });
      await view.page.waitForTimeout(300);
      assert.deepEqual(await listed(view), [
        ['Garden Club', ...GARDEN_ROWS],
        ['Ledger', ...LEDGER_ROWS],
      ]);
      await view.world('release', 'notifications.stillUnread');
      await view.world('release', 'notifications.local');
      await lists(view, ['Garden Club', 'Rain is due tonight'], ['Ledger', ...LEDGER_ROWS]);

      await view.world('forget', GARDEN);
      await lists(view, ['Ledger', ...LEDGER_ROWS]);
      await view.world('setAccountData', 'm.ignored_user_list', { ignored_users: { [ADA]: {} } });
      await lists(view, ['Ledger', 'The audit is done']);
      // Read on another device.
      await view.world('change', LEDGER, {}, { fullyReadEventId: '$sign' });
      await view.world('unread', LEDGER, {});
      await says(view, 'No new notifications').waitFor();
      assert.deepEqual(await listed(view), []);
      assert.equal((await view.asked('notifications.list')).length, 1);
    }
  );

  check('mentions alone', {}, async (view) => {
    const { page } = view;
    const mention = { roomId: LEDGER, id: '$sign' };
    await open(view, [LISTED], [{ roomId: LEDGER, id: '$fees', highlight: true }]);
    await lists(view, ['Garden Club', ...GARDEN_ROWS], ['Ledger', ...LEDGER_ROWS, 'Fees are due']);
    assert.equal(await view.button('All').getAttribute('aria-pressed'), 'true');
    await view.button('Mentions').click();
    await lists(view, ['Ledger', 'Robin Vale, please sign', 'Fees are due']);
    assert.match(page.url(), /#\/home\/notifications\/\?only=highlight$/);
    assert.equal(await view.button('Mentions').getAttribute('aria-pressed'), 'true');

    // Back comes to it as it was.
    await row(view, mention.id).click();
    await eventually(() => view.title.innerText(), 'Ledger');
    await page.goBack();
    await lists(view, ['Ledger', 'Robin Vale, please sign', 'Fees are due']);
    assert.equal(await view.button('Mentions').getAttribute('aria-pressed'), 'true');
    await view.button('Mark as read: Ledger').click();
    await says(view, 'No new mentions').waitFor();
    await view.button('All').click();
    await lists(view, ['Garden Club', ...GARDEN_ROWS]);
  });

  check('a room is marked as read, and says when it could not be', {}, async (view) => {
    await open(view);
    const mark = view.button('Mark as read: Ledger');
    await mark.waitFor();
    await view.world('refuse', 'room.markRead');
    await mark.click();
    const ledger = group(view, LEDGER);
    await ledger.getByText('Could not mark the room as read.').waitFor();
    await lists(view, ['Garden Club', ...GARDEN_ROWS], ['Ledger', ...LEDGER_ROWS]);
    assert.equal((await view.asked('notifications.list')).length, 1);

    await view.world('allow', 'room.markRead');
    await mark.click();
    await lists(view, ['Garden Club', ...GARDEN_ROWS]);
    const asked = { roomId: LEDGER, private: false, mainOnly: true, keepMarkedUnread: true };
    assert.deepEqual(await view.asked('room.markRead'), [asked, asked]);
    await eventually(async () => (await view.asked('notifications.list')).length, 2);
  });

  check('all rooms that are listed are marked as read at once', {}, async (view) => {
    const { page } = view;
    await view.link('Notifications').waitFor();
    await write(view, ATTIC, { id: '$roof', sender: DOV, text: 'The roof leaks' }, { messages: 1 });
    await open(view);
    await lists(view, ['Garden Club', ...GARDEN_ROWS], ['Ledger', ...LEDGER_ROWS]);
    const all = view.button('Mark all as read');
    await view.world('hold', 'room.markRead');
    await all.click();
    await eventually(() => all.getAttribute('aria-busy'), 'true');
    await all.click({ force: true });
    const before = (await view.asked('notifications.local')).length;
    await view.world('release', 'room.markRead');
    await says(view, 'No new notifications').waitFor();
    // One request for each room of the list, none for the one it does not
    // have, and the homeserver's list once.
    assert.deepEqual((await view.asked('room.markRead')).map(({ roomId }) => roomId).sort(), [
      GARDEN,
      LEDGER,
    ]);
    assert.equal((await view.asked('notifications.list')).length, 2);
    await page.waitForTimeout(300);
    assert.ok((await view.asked('notifications.local')).length - before <= 3);
    // Off, not gone.
    assert.equal(await all.isDisabled(), true);
  });

  check('nothing is said to be new or not before it is known', {}, async (view) => {
    const { page } = view;
    await view.link('Notifications').waitFor();
    const reads = ['notifications.list', 'notifications.local', 'notifications.stillUnread'];
    for (const method of reads) await view.world('hold', method);
    // The homeserver has not heard yet that this was read.
    await view.world('change', GARDEN, {}, { fullyReadEventId: '$rain' });
    await view.world('unread', GARDEN, {});
    await page.evaluate(() => {
      const seen = [];
      Reflect.set(window, 'seen', seen);
      const look = () => {
        const shown = document.querySelector('[data-testid="inbox-notifications"]');
        if (shown) {
          const says = shown.textContent.includes('No new');
          const waits = shown.querySelector('[data-testid="notifications-loading"]') !== null;
          const rows = shown.querySelectorAll('[data-testid="search-result"]').length;
          const now = `${says ? 'none' : ''}${waits ? 'waiting' : ''}${rows > 0 ? 'rows' : ''}`;
          if (seen.at(-1) !== now) seen.push(now);
        }
        requestAnimationFrame(look);
      };
      look();
    });
    const seen = () => page.evaluate(() => Reflect.get(window, 'seen'));
    await open(view, [[{ roomId: GARDEN, id: '$rain', read: false }]]);
    await waiting(view).waitFor();
    for (const method of reads) {
      await page.waitForTimeout(150);
      assert.deepEqual(await seen(), ['waiting'], `before ${method}`);
      await view.world('release', method);
    }
    await says(view, 'No new notifications').waitFor();
    await page.waitForFunction(() => Reflect.get(window, 'seen').length > 1);
    assert.deepEqual(await seen(), ['waiting', 'none']);

    // It stays said until something is there.
    await view.world('hold', 'notifications.local');
    await view.world('setNotified', [[]], [{ roomId: ATTIC, id: '$roof' }]);
    await write(view, ATTIC, { id: '$roof', sender: DOV, text: 'The roof leaks' }, { messages: 1 });
    await page.waitForTimeout(200);
    await view.world('release', 'notifications.local');
    await lists(view, ['Attic', 'The roof leaks']);
    // And the last row leaves with the word that nothing is new.
    await view.world('hold', 'notifications.list');
    await view.button('Mark as read: Attic').click();
    await view.askedFor('room.markRead', {
      roomId: ATTIC,
      private: false,
      mainOnly: true,
      keepMarkedUnread: true,
    });
    await page.waitForTimeout(200);
    await view.world('release', 'notifications.list');
    await says(view, 'No new notifications').waitFor();
    await page.waitForFunction(() => Reflect.get(window, 'seen').length > 3);
    assert.deepEqual(await seen(), ['waiting', 'none', 'rows', 'none']);
  });

  check('it opens again with what stood there', {}, async (view) => {
    await open(view);
    await lists(view, ['Garden Club', ...GARDEN_ROWS], ['Ledger', ...LEDGER_ROWS]);
    await view.link('Invites').click();
    await pageOf(view).waitFor({ state: 'detached' });
    await view.world('hold', 'notifications.list');
    await view.world('hold', 'notifications.stillUnread');
    await view.link('Notifications').click();
    await lists(view, ['Garden Club', ...GARDEN_ROWS], ['Ledger', ...LEDGER_ROWS]);
    assert.equal(await waiting(view).count(), 0);
    await view.world('release', 'notifications.list');
    await view.world('release', 'notifications.stillUnread');
  });

  check('a list that cannot be read says why, beside what is known', {}, async (view) => {
    const alert = pageOf(view).getByRole('alert');
    await view.link('Notifications').waitFor();
    await view.world('refuse', 'notifications.list', 'The homeserver could not be reached.');
    await open(view, [LISTED], []);
    await alert.waitFor();
    assert.equal(
      await alert.innerText(),
      'Notifications could not be loaded. The homeserver could not be reached.'
    );
    assert.equal(await says(view, 'No new notifications').count(), 0);
    assert.equal(await waiting(view).count(), 0);
    assert.equal(await view.button('Mark all as read').isDisabled(), true);

    await view.world('allow', 'notifications.list');
    await view.button('Try again').click();
    await lists(view, ['Garden Club', ...GARDEN_ROWS], ['Ledger', ...LEDGER_ROWS]);
    assert.equal(await alert.count(), 0);

    // With rows there, they stay under it.
    await view.world('refuse', 'notifications.stillUnread', 'The check failed.');
    await view.button('Refresh').click();
    await alert.getByText('The check failed.').waitFor();
    await lists(view, ['Garden Club', ...GARDEN_ROWS], ['Ledger', ...LEDGER_ROWS]);
  });

  check('a homeserver without a list', {}, async (view) => {
    await open(view, null, [{ roomId: LEDGER, id: '$sign', highlight: true }]);
    const line = says(view, 'Your homeserver does not keep a list of notifications.');
    await line.waitFor();
    await lists(view, ['Ledger', 'Robin Vale, please sign']);
    assert.equal(await view.button('Try again').count(), 0);
    // It is not asked again on this visit.
    await view.button('Refresh').click();
    await view.button('Mentions').click();
    await line.waitFor();
    await lists(view, ['Ledger', 'Robin Vale, please sign']);
    await view.button('Mark as read: Ledger').click();
    await says(view, 'No new mentions').waitFor();
    assert.equal((await view.asked('notifications.list')).length, 1);
  });

  check('further pages come as the end comes near', {}, async (view) => {
    const { page } = view;
    const notes = (from, to) =>
      Array.from({ length: from - to + 1 }, (_, index) => ({
        roomId: TRAIL,
        id: `$note-${from - index}`,
      }));
    await view.link('Notifications').waitFor();
    await view.world('change', TRAIL, {}, { fullyReadEventId: '$note-190' });
    await view.world('unread', TRAIL, { messages: 70 });
    await open(view, [
      notes(260, 231),
      notes(230, 201),
      notes(200, 171),
      notes(170, 141),
      notes(140, 111),
    ]);
    const cursors = async () => (await view.asked('notifications.list')).map(({ from }) => from);
    const last = async () => (await listed(view))[0].at(-1);
    const down = () =>
      pageOf(view).evaluate((content) => {
        const scroller = content.parentElement;
        scroller.scrollTop = scroller.scrollHeight;
      });
    await row(view, '$note-260').waitFor();
    await page.waitForTimeout(200);
    assert.deepEqual(await cursors(), [undefined], 'nobody is near the end');

    await view.world('refuse', 'notifications.list', 'Too busy.');
    await down();
    const alert = pageOf(view).getByRole('alert');
    await alert.getByText('Notifications could not be loaded. Too busy.').waitFor();
    assert.equal(await last(), 'Trail note 231');
    await view.world('allow', 'notifications.list');
    await view.button('Try again').click();
    await eventually(last, 'Trail note 201');
    await down();
    await eventually(last, 'Trail note 191');
    // The page after these has read messages alone: the last one asked for.
    await down();
    await eventually(cursors, [undefined, '1', '1', '2', '3']);
    await down();
    await page.waitForTimeout(200);
    assert.equal((await cursors()).length, 5);

    // Opened from far down, Back comes to that place.
    await row(view, '$note-195').scrollIntoViewIfNeeded();
    const place = await top(row(view, '$note-195'));
    await row(view, '$note-195').click();
    await eventually(() => view.title.innerText(), 'Trail Notes');
    await view.world('hold', 'notifications.stillUnread');
    await page.goBack();
    await row(view, '$note-195').waitFor();
    await eventually(async () => Math.abs((await top(row(view, '$note-195'))) - place) <= 2, true);
    await view.button('Scroll to Top').click();
    await eventually(() => view.inSight(view.button('Mark all as read')), true);
    await view.world('release', 'notifications.stillUnread');
  });

  check('the keyboard goes from message to message', {}, async (view) => {
    const { page } = view;
    await open(view);
    await lists(view, ['Garden Club', ...GARDEN_ROWS], ['Ledger', ...LEDGER_ROWS]);
    const focused = () =>
      page.evaluate(() => {
        const { activeElement } = document;
        return activeElement.getAttribute('aria-label') ?? activeElement.innerText;
      });
    await view.button('Mark all as read').focus();
    const stops = [];
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('Tab');
      stops.push(await focused());
    }
    assert.deepEqual(stops, [
      'Mark as read: Garden Club',
      RAIN,
      BEANS,
      'Mark as read: Ledger',
      SIGN,
      AUDIT,
    ]);
    const ring = await row(view, '$audit').evaluate((one) => getComputedStyle(one).outlineStyle);
    assert.equal(ring, 'solid', 'the message shows that it has the focus');
    await page.keyboard.press('Enter');
    await eventually(() => view.title.innerText(), 'Ledger');
  });

  check('what is in a message keeps its own click', {}, async (view) => {
    const { page, context } = view;
    await context.route('https://tides.example/**', (route) => route.fulfill({ body: 'tides' }));
    const content = {
      msgtype: 'm.text',
      body: 'Look at https://tides.example/today and guess who wins',
      format: 'org.matrix.custom.html',
      formatted_body:
        'Look at <a href="https://tides.example/today">the tides</a> and guess <span data-mx-spoiler>who wins</span> tonight',
    };
    const body = { t: 'message', eventType: 'm.room.message', content };
    await view.link('Notifications').waitFor();
    await write(view, HARBOR, { id: '$tip', sender: ADA, body }, { messages: 1 });
    await open(view, [[{ roomId: HARBOR, id: '$tip' }]]);
    const tip = row(view, '$tip');
    const other = context.waitForEvent('page');
    await tip.getByRole('link', { name: 'the tides' }).click();
    await (await other).close();
    await tip.getByRole('button', { name: 'Spoiler' }).click();
    await tip.getByText('who wins').waitFor();
    // Marking words with the mouse is no click either.
    const words = await tip.getByText('tonight').boundingBox();
    await page.mouse.move(words.x + 2, words.y + words.height / 2);
    await page.mouse.down();
    await page.mouse.move(words.x + 40, words.y + words.height / 2, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    assert.ok(page.url().endsWith(AT), page.url());
    await page.evaluate(() => window.getSelection().removeAllRanges());
    await tip.getByText('tonight').click({ position: { x: 3, y: 8 } });
    await eventually(() => view.title.innerText(), 'Harbor Plans');
  });

  check('each message stands for itself, whatever the others hold', {}, async (view) => {
    const { page } = view;
    const file = { msgtype: 'm.file', url: 'mxc://x.org/f', body: 'plan.pdf' };
    const picture = { msgtype: 'm.image', url: 'mxc://x.org/p', body: 'bay.png' };
    const said = {
      first: { msgtype: 'm.text', body: 'The first one' },
      type: { ...file, info: { mimetype: 5 } },
      name: { ...file, filename: { of: 'a plan' } },
      nameless: { ...file, body: 7 },
      film: { ...file, msgtype: 'm.video', info: { mimetype: {} } },
      picture: { ...picture, info: { mimetype: [], thumbnail_info: { mimetype: 5 } } },
      raised: {
        msgtype: 'm.text',
        body: 'a2',
        format: 'org.matrix.custom.html',
        formatted_body: 'a<sup>2</sup>',
      },
      last: { msgtype: 'm.text', body: 'The last one' },
    };
    const ids = Object.keys(said).map((name) => `$${name}`);
    await view.link('Notifications').waitFor();
    for (const [name, content] of Object.entries(said)) {
      const body = { t: 'message', eventType: 'm.room.message', content };
      await write(view, HARBOR, { id: `$${name}`, sender: ADA, body }, { messages: ids.length });
    }
    // One element that cannot be made, so that its message cannot be drawn.
    await page.evaluate(() => {
      const make = document.createElement.bind(document);
      document.createElement = (name, options) => {
        if (name === 'sup') throw new Error('No such element here');
        return make(name, options);
      };
    });
    await open(view, [ids.map((id) => ({ roomId: HARBOR, id }))]);
    await row(view, '$first').getByText('The first one').waitFor();
    await row(view, '$last').getByText('The last one').waitFor();
    await row(view, '$type').getByText('plan.pdf').waitFor();
    await row(view, '$name').getByText('plan.pdf').first().waitFor();
    await row(view, '$nameless').getByText('Unnamed File').waitFor();
    await row(view, '$film').getByText('plan.pdf').waitFor();
    const failed = says(view, "Couldn't display this message (m.room.message)");
    assert.equal(await failed.count(), 1);
    // Who wrote it and the way to it are still there.
    await row(view, '$raised').getByText('Ada Quill').waitFor();
    await row(view, '$raised').getByRole('button', { name: 'Open: Ada Quill' }).waitFor();
  });

  check('the browser is told who wrote, where the chat does not say it', {}, async (view) => {
    const { page } = view;
    await view.link('Notifications').waitFor();
    // Shown by nobody, and written down instead.
    await page.evaluate(() => {
      window.notified = [];
      function Notified(title, { body }) {
        const shown = { title, body, close: () => undefined, onshow: undefined };
        window.notified.push(shown);
        queueMicrotask(() => shown.onshow?.());
        return shown;
      }
      Notified.permission = 'granted';
      Object.assign(window, { Notification: Notified });
    });
    const told = () => page.evaluate(() => window.notified.map(({ title, body }) => [title, body]));
    const text = 'Boots on?';
    const chat = '!ada:example.org';
    await view.world('notify', chat, '$one', { sender: ADA, name: 'Ada Quill', text });
    await eventually(told, [['Ada Quill', text]]);
    await view.world('change', chat, { name: 'Ada and Bram', joinedCount: 3 });
    await view.world('notify', chat, '$two', { sender: BRAM, name: 'Bram\n\u202eTenfold', text });
    await eventually(async () => (await told())[1], ['Ada and Bram', `Bram Tenfold: ${text}`]);
  });

  const looks = { wide: {}, narrow: { viewport: { width: 760, height: 900 } }, phone: PHONE };
  Object.entries(looks).forEach(([name, screen]) => {
    check(`lines, headings and buttons keep their measure, ${name}`, { screen }, async (view) => {
      const { page } = view;
      await view.link('Notifications').waitFor({ state: 'attached' });
      await view.world('addAccount', {
        account: '@robin:other.example',
        displayName: 'Robin at work',
      });
      await view.world('setNotified', [LISTED]);
      await page.goto(page.url().replace(/#.*/, `#${AT}`));
      await lists(view, ['Garden Club', ...GARDEN_ROWS], ['Ledger', ...LEDGER_ROWS]);
      const heights = await pageOf(view)
        .locator('[data-testid="search-result-group"] > header')
        .evaluateAll((all) => all.map((one) => one.getBoundingClientRect().height));
      assert.deepEqual(heights, [56, 56]);
      const all = await view.button('Mark all as read').boundingBox();
      const first = pageOf(view).locator('[data-testid="search-result-group"]').first();
      assert.equal((await first.boundingBox()).y - all.y - all.height, 12);
      const tools = ['Mark all as read', 'Mark as read: Ledger'];
      for (const one of tools) assert.equal((await view.button(one).boundingBox()).height, 32);
      assert.deepEqual(await tooNearLines(pageOf(view)), []);
      assert.deepEqual(await unevenButtons(page), []);
      assert.equal(await page.getByTestId('page-account').count(), 1);
      const wider = () =>
        page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      assert.equal(await wider(), false);
      await view.world('refuse', 'notifications.list', 'The homeserver could not be reached.');
      await view.button('Refresh').click();
      await pageOf(view).getByRole('alert').waitFor();
      assert.deepEqual(await tooNearLines(pageOf(view)), []);
    });
  });

  check('on a phone the arrow leads to the list', { phone: true, at: AT }, async (view) => {
    await pageOf(view).waitFor();
    await view.button('Back').click();
    await view.sees(view.link('Notifications'), 'the list is in front');
    await view.link('Notifications').click();
    await view.sees(view.button('Mentions'), 'the page is in front');
  });
});
