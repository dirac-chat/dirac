// The threads of a room in the whole app, on the mock backend: their list under
// the rooms, what is unread in them, more of them page by page, and a thread
// in the room's place, with its header and the ways back.
import assert from 'node:assert/strict';
import { fingerOn } from './support/touch.mjs';
import { BesideList } from './support/besideList.mjs';
import { NOW, eventually, keepsBusy, mainViewSuite } from './support/mainView.mjs';

const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const CLEO = '@cleo:example.org';
const HARBOR = '!harbor:example.org';
const TRAIL = '!trail:example.org';
const at = `/home/${HARBOR}`;
const PIER = 'See you at the pier';
const ORDER = 'I can order the planks';
const BERTHS = 'Two berths need planks';

const IPAD = {
  hasTouch: true,
  userAgent:
    'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
};
const LONG = '!attic:example.org';
/** A thread of 1000 messages, of which as many come at a time as fit on a page, each a while after it is asked for. */
const longThread = (late = 150, newestBy = ADA) => [
  [
    'history',
    LONG,
    Array.from({ length: 1000 }, (_, index) => ({
      id: `$box-${index + 1}`,
      sender: index === 999 ? newestBy : ADA,
      text: `Box ${index + 1}`,
      ts: NOW - (1001 - index) * 60_000,
      ...(index > 0 && { threadRoot: '$box-1' }),
      ...(index === 998 && {
        inReplyTo: {
          eventId: '$box-301',
          event: {
            t: 'ready',
            event: {
              id: '$box-301',
              eventId: '$box-301',
              sender: ADA,
              ts: NOW - 700 * 60_000,
              isOwn: false,
              body: { t: 'message', content: { msgtype: 'm.text', body: 'Box 301' } },
            },
          },
        },
      }),
    })),
  ],
  ['loadThreadsBy', 100],
  ['answerAfter', 'timeline.paginate', late],
];
/** Goes to an address within the app. */
const goes = (view, to) =>
  view.page.evaluate((address) => {
    window.location.hash = address;
  }, to);
/** Notes, frame by frame, which messages of the thread are in sight. */
const watchBoxes = (view) =>
  view.page.evaluate(() => {
    /** @type {Set<number>} */
    const seen = new Set();
    /** @type {any} */ (window).boxesSeen = () => [...seen];
    const look = () => {
      const view = document.querySelector('[data-testid="timeline"]')?.getBoundingClientRect();
      document
        .querySelectorAll('[data-testid="timeline"] [data-message-id^="$box-"]')
        .forEach((row) => {
          const { top, bottom, height } = row.getBoundingClientRect();
          if (view && height > 0 && bottom > view.top && top < view.bottom)
            seen.add(Number(row.getAttribute('data-message-id')?.slice(5)));
        });
      requestAnimationFrame(look);
    };
    look();
  });
const boxesSeen = (view) => view.page.evaluate(() => /** @type {any} */ (window).boxesSeen());
/** How often a thread was marked as read. */
const threadReads = async (view) =>
  (await view.asked('timeline.markRead')).filter(({ focus }) => focus.t === 'thread').length;

/** The first words of the threads listed, from top to bottom. */
const titles = (view) =>
  view.page.locator('[data-thread-id]').evaluateAll((all) =>
    all
      .map((one) => ({ title: one.title, top: one.getBoundingClientRect().top }))
      .sort((a, b) => a.top - b.top)
      .map(({ title }) => title)
  );
const lists = (view, expected, what = 'the threads') =>
  eventually(() => titles(view), expected, what);
/** From now on the page puts off what is drawn only when there is time. */
const busy = (view, now = true) => view.page.evaluate((is) => window.busy(is), now);
const thread = (view, rootId) => view.page.locator(`[data-thread-id="${rootId}"]`);
const header = (view) => view.page.getByTestId('thread-header');

const oak = { id: '$oak', sender: ADA, text: 'Oak or pine?', threadRoot: '$order' };
const nails = { id: '$nails', sender: BRAM, text: 'Nails as well', threadRoot: '$planks' };
const ebb = { id: '$ebb', sender: CLEO, text: 'And the ebb?', threadRoot: '$tides' };

/** Harbor Plans with threads, the one written in last at the top. */
const withThreads = async (view) => {
  await view.message(PIER).waitFor();
  for (const reply of [ebb, nails, oak]) await view.world('push', HARBOR, reply);
  await lists(view, [ORDER, 'Two berths need planks', 'High tide is at noon']);
};

/** Where a message went. */
const sentTo = async (view, text) => {
  const sent = async () =>
    (await view.asked('timeline.send')).find(({ content }) => content.body === text);
  await eventually(async () => !!(await sent()), true, 'sent');
  return (await sent()).focus;
};
/** Writes into the message box that is there and sends it. Says where it went, once it has. */
const writes = async (view, text, phone, went = true) => {
  await view.composer.click();
  await view.page.keyboard.type(text);
  if (phone) await view.button('Send').tap();
  else await view.page.keyboard.press('Enter');
  return went ? sentTo(view, text) : undefined;
};
/** Chooses to answer a message in a thread, from its menu. */
const replyInThread = async (view, text, phone) => {
  // Another message can quote it below.
  const words = view.message(text).first();
  if (!phone) {
    await words.click({ button: 'right' });
    await view.choose('Reply in Thread');
    return;
  }
  const { x, y, height } = await words.boundingBox();
  const touch = await fingerOn(view.page);
  const sheet = view.page.getByRole('dialog');
  await touch('touchStart', [x + 20, y + height / 2]);
  const reply = sheet.getByRole('button', { name: 'Reply in Thread', exact: true });
  await reply.waitFor();
  await touch('touchEnd');
  await view.page.waitForTimeout(400);
  await reply.tap();
  await sheet.waitFor({ state: 'detached' });
};
const inThread = (rootId) => ({ t: 'thread', rootId });
const IN_ROOM = { t: 'live' };

/** The ways into a thread from its room; the one at `ORDER`, if none is named. */
const WAYS_IN = {
  'from the list of threads': async (view, phone) => {
    if (phone) await view.button('Back').tap();
    await busy(view);
    await thread(view, '$order').getByRole('button').click();
  },
  'from the line below its message': async (view) => {
    await busy(view);
    await view.button('1 reply').click();
  },
  'by a reply sent into it': async (view, phone) => {
    await replyInThread(view, BERTHS, phone);
    await busy(view);
    assert.deepEqual(await writes(view, 'Pine it is', phone), inThread('$planks'));
    return '$planks';
  },
  'from a mention in it': async (view, phone) => {
    const list = new BesideList(view, 'Recent Mentions');
    if (phone) {
      await view.button('More options').tap();
      await view.page.getByTestId('room-menu-mentions').tap();
    } else {
      await list.toggle.click();
    }
    await list.row('$oak').getByText('Oak or pine?').waitFor();
    await busy(view);
    await list.row('$oak').getByText('Oak or pine?').click();
  },
};

/** The ways from the thread back into its room. */
const WAYS_OUT = {
  'by its own button': (view) => view.button('Back to the room').click(),
  "from the room's row": async (view, phone) => {
    if (phone) await view.button('Back').tap();
    await view.row('Harbor Plans').click();
  },
  'by Back': (view) => view.page.goBack(),
};

await mainViewSuite((check) => {
  check('the threads of a room are listed under the rooms', { at }, async (view) => {
    const { page } = view;
    await view.message(PIER).waitFor();
    await page.getByText('No threads yet', { exact: true }).waitFor();
    await withThreads(view);
    // A reply brings its thread to the top; it shows what was said last.
    await view.world('push', HARBOR, { ...ebb, id: '$ebb2', text: 'At six' });
    await lists(view, ['High tide is at noon', ORDER, 'Two berths need planks']);
    await eventually(
      async () => (await thread(view, '$tides').innerText()).includes('At six'),
      true
    );
    // Asked for again, all of them stay.
    const rows = await page.locator('[data-thread-id]').elementHandles();
    await view.world('interruptThreads', HARBOR);
    await page.waitForTimeout(300);
    await lists(view, ['High tide is at noon', ORDER, 'Two berths need planks'], 'meanwhile');
    await view.world('resumeThreads', HARBOR);
    await page.waitForTimeout(200);
    await lists(view, ['High tide is at noon', ORDER, 'Two berths need planks'], 'again');
    const stayed = await Promise.all(rows.map((one) => one.evaluate((had) => had.isConnected)));
    assert.deepEqual(stayed, [true, true, true], 'the same rows');
    // Another room has its own.
    await view.openRoom('Trail Notes');
    await page.getByText('No threads yet', { exact: true }).waitFor();
    await lists(view, []);
  });

  check('threads of the same moment keep their order', { at }, async (view) => {
    await withThreads(view);
    for (const rootId of ['$order', '$planks', '$tides']) {
      await view.world('setThread', HARBOR, rootId, { ts: NOW });
    }
    await view.page.waitForTimeout(150);
    const before = await titles(view);
    assert.equal(before.length, 3);
    for (let times = 0; times < 2; times += 1) {
      await view.world('resendThreads', HARBOR);
      await view.page.waitForTimeout(150);
      assert.deepEqual(await titles(view), before, 'sent again');
    }
  });

  check('a thread takes the place of the room, and leads back to it', { at }, async (view) => {
    const { page } = view;
    await withThreads(view);
    await thread(view, '$order').getByRole('button').click();
    await header(view).getByText('Harbor Plans', { exact: true }).waitFor();
    await view.message('Oak or pine?').waitFor();
    assert.deepEqual(await view.order(ORDER, 'Oak or pine?', PIER), [ORDER, 'Oak or pine?']);
    assert.match(page.url(), /thread=%24order/);
    // What comes in it shows, what comes in the room does not.
    await view.world('push', HARBOR, { ...oak, id: '$pine', sender: BRAM, text: 'Pine will do' });
    await view.message('Pine will do').waitFor();
    await view.world('push', HARBOR, { id: '$gulls', sender: ADA, text: 'Mind the gulls' });
    assert.equal(await view.message('Mind the gulls').count(), 0);
    // An answer goes into it.
    await view.composer.click();
    await page.keyboard.type('Pine then');
    await page.keyboard.press('Enter');
    await view.message('Pine then').waitFor();
    // Another one takes its place.
    await thread(view, '$tides').getByRole('button').click();
    await view.message('And the ebb?').waitFor();
    assert.equal(await view.message('Oak or pine?').count(), 0);
    // Back from it is the room, at the message it starts at.
    await view.button('Back to the room').click();
    await header(view).waitFor({ state: 'detached' });
    await view.sees(view.message('High tide is at noon'));
    assert.equal(await view.message('Pine then').count(), 0, 'the answer is not in the room');
  });

  check(
    'where little is left above a keyboard, a thread needs no room header',
    { at },
    async (view) => {
      const { page } = view;
      await withThreads(view);
      await thread(view, '$order').getByRole('button').first().click();
      await header(view).waitFor();
      // As `utils/pageStaysPut.ts` says it on an iPhone on its side.
      const short = (on) =>
        page.evaluate((mark) => document.documentElement.toggleAttribute('data-short', mark), on);
      await short(true);
      await view.title.waitFor({ state: 'hidden' });
      assert.equal(await header(view).isVisible(), true, 'the header with the way back stays');
      await short(false);
      await view.title.waitFor();
      // What brought the keyboard may be the search field in the room's header.
      const search = page.getByLabel('Search messages', { exact: true });
      await search.click();
      await short(true);
      await page.waitForTimeout(100);
      assert.equal(await search.isVisible(), true, 'the search field stays');
      await page.keyboard.type('oak');
      assert.equal(await search.inputValue(), 'oak', 'and is typed into');
    }
  );

  for (const phone of [false, true]) {
    const where = phone ? ' on a phone' : '';
    const options = { at, phone, before: keepsBusy };
    const start = async (view) => {
      await view.message(PIER).waitFor();
      await view.world('push', HARBOR, { ...oak, highlighted: true });
      await view.world('patch', HARBOR, '$order', {
        threadSummary: { count: 1, latest: { t: 'unavailable' } },
      });
      await view.button('1 reply').waitFor();
    };

    for (const [way, open] of Object.entries(WAYS_IN)) {
      check(`a thread opened ${way}${where} takes what is typed next`, options, async (view) => {
        await start(view);
        const rootId = (await open(view, phone)) ?? '$order';
        const opened = () => decodeURIComponent(view.page.url()).endsWith(`thread=${rootId}`);
        await eventually(opened, true, 'its address');
        assert.deepEqual(await writes(view, 'Pine then', phone), inThread(rootId));
        await busy(view, false);
        await header(view).waitFor();
        await view.sees(view.message('Pine then'));
      });
    }

    for (const [root, text, into] of [
      ['$order', ORDER, 'a thread'],
      ['$planks', BERTHS, 'a new thread'],
    ]) {
      const what = `what follows a reply into ${into} goes there before the reply is taken${where}`;
      check(what, options, async (view) => {
        await start(view);
        await replyInThread(view, text, phone);
        await view.world('hold', 'timeline.send');
        await busy(view);
        await writes(view, 'Pine it is', phone, false);
        await writes(view, 'And nails', phone, false);
        await view.page.keyboard.type('And glue');
        await busy(view, false);
        await header(view).waitFor();
        assert.match(await view.composer.innerText(), /And glue/);
        await view.world('release', 'timeline.send');
        assert.deepEqual(await sentTo(view, 'Pine it is'), inThread(root));
        assert.deepEqual(await sentTo(view, 'And nails'), inThread(root));
        await view.sees(view.message('Pine it is'));
        await view.sees(view.message('And nails'));
        assert.match(await view.composer.innerText(), /And glue/);
      });
    }

    check(
      `a reply into a thread that is not taken stays in sight${where}`,
      options,
      async (view) => {
        await start(view);
        await view.world('refuse', 'timeline.send', 'No room on this device');
        await replyInThread(view, ORDER, phone);
        await writes(view, 'Pine it is', phone, false);
        const card = view.page.locator('[data-outbox-entry]');
        await header(view).waitFor();
        await view.sees(card.getByText('Pine it is'));
        await view.sees(card.getByText('Failed — No room on this device'));
        assert.equal(await card.getByText('in main chat').count(), 0);
        // Taken back, it is in the box below, and goes where it was meant to.
        await card.getByRole('button', { name: 'Remove' }).click();
        await card.waitFor({ state: 'detached' });
        await eventually(async () => /Pine it is/.test(await view.composer.innerText()), true);
        await view.world('allow', 'timeline.send');
        await writes(view, ' then', phone, false);
        assert.deepEqual(await sentTo(view, 'Pine it is then'), inThread('$order'));
      }
    );

    for (const [way, leave] of Object.entries(WAYS_OUT)) {
      check(`a thread left ${way}${where} takes nothing more`, options, async (view) => {
        await start(view);
        await view.button('1 reply').click();
        await view.message('Oak or pine?').waitFor();
        await busy(view);
        await leave(view, phone);
        await eventually(() => /thread=/.test(view.page.url()), false, 'the address');
        assert.deepEqual(await writes(view, 'Mind the gulls', phone), IN_ROOM);
        await busy(view, false);
        await header(view).waitFor({ state: 'detached' });
        await view.sees(view.message('Mind the gulls'));
      });
    }
  }

  for (const phone of [false, true]) {
    const where = phone ? ' on a phone' : '';
    const name = `Back after the room's row was pressed in a thread${where}`;
    check(name, { at, phone }, async (view) => {
      const { page } = view;
      const press = () => WAYS_OUT["from the room's row"](view, phone);
      await view.message(PIER).waitFor();
      await view.world('push', HARBOR, ebb);
      if (phone) await view.button('Back').tap();
      await thread(view, '$tides').getByRole('button').click();
      await view.message('And the ebb?').waitFor();
      await press();
      await header(view).waitFor({ state: 'detached' });
      await view.sees(view.message(PIER));
      // The room that is open already is no step of its own.
      const steps = () => page.evaluate(() => window.history.length);
      const before = await steps();
      await press();
      assert.equal(await steps(), before);
      await page.goBack();
      if (phone) {
        // The room took the thread's place: before it is the room again.
        await view.sees(view.message(PIER));
        assert.equal(await header(view).count(), 0);
      } else {
        await view.message('And the ebb?').waitFor();
        await header(view).waitFor();
      }
    });
  }

  check('Back leads from a thread to where one was', { at }, async (view) => {
    const { page } = view;
    await withThreads(view);
    const order = thread(view, '$order').getByRole('button');
    await order.click();
    await view.message('Oak or pine?').waitFor();
    // Pressed again, it is as open as before.
    await order.click();
    await order.click();
    await page.waitForTimeout(200);
    await view.message('Oak or pine?').waitFor();
    await page.goBack();
    await header(view).waitFor({ state: 'detached' });
    await view.message(PIER).waitFor();
    await page.goForward();
    await view.message('Oak or pine?').waitFor();
  });

  check('a thread is opened and left with keys', { at }, async (view) => {
    const { page } = view;
    await withThreads(view);
    await thread(view, '$order').getByRole('button').focus();
    await page.keyboard.press('Enter');
    await header(view).waitFor();
    await view.message('Oak or pine?').waitFor();
    await view.button('Back to the room').focus();
    await page.keyboard.press('Enter');
    await header(view).waitFor({ state: 'detached' });
    // One writes on in the room.
    await view.ready();
  });

  check('a thread names its room, however it is called', { at }, async (view) => {
    await withThreads(view);
    await thread(view, '$order').getByRole('button').click();
    const names = async () =>
      (await header(view).innerText()).split('\n').filter((line) => line !== '');
    await eventually(names, ['Thread', 'Harbor Plans']);
    await view.world('change', HARBOR, { name: 'Pier Plans' });
    await eventually(names, ['Thread', 'Pier Plans']);
    await view.world('change', HARBOR, { name: '' });
    await eventually(names, ['Thread', '#harbor:example.org']);
    await view.world('change', HARBOR, { canonicalAlias: undefined });
    await eventually(names, ['Thread', HARBOR]);
  });

  check('what is unread in a thread is counted at it', { at }, async (view) => {
    await withThreads(view);
    const said = (rootId) => thread(view, rootId).getByRole('button').innerText();
    await view.world('setThread', HARBOR, '$planks', {
      unread: { messages: 3, notifications: 3, mentions: 0 },
    });
    await view.world('setThread', HARBOR, '$tides', {
      unread: { messages: 2, notifications: 2, mentions: 1 },
    });
    await view.button(/Two berths need planks.*3 unread messages/).waitFor();
    await view.button(/High tide is at noon.*mention/).waitFor();
    assert.equal((await said('$order')).includes('unread'), false);
    // Marks move no thread.
    await lists(view, [ORDER, 'Two berths need planks', 'High tide is at noon']);
    await view.world('setThread', HARBOR, '$planks', {
      unread: { messages: 0, notifications: 0, mentions: 0 },
    });
    await view.button(/Two berths need planks.*unread/).waitFor({ state: 'detached' });
  });

  check(
    'more threads come as one scrolls, and a load that failed is tried again',
    { at: '/home/!attic:example.org' },
    async (view) => {
      const { page } = view;
      await view.message('Boxes are upstairs').waitFor();
      const replies = Array.from({ length: 60 }, (_, index) => ({
        id: `$reply-${index + 1}`,
        sender: BRAM,
        text: `Reply ${index + 1}`,
        ts: NOW - (60 - index) * 1000,
        threadRoot: `$note-${index + 1}`,
      }));
      await view.world('push', TRAIL, ...replies);
      await view.world('pageThreads', TRAIL, 20);
      await view.world('refuse', 'threads.more', 'No connection');
      await view.openRoom('Trail Notes');
      const first = 'Trail note 60';
      await view.page.locator('[data-thread-id="$note-60"]').waitFor();
      await eventually(async () => (await titles(view))[0], first);
      assert.equal((await titles(view)).length, 20);
      const more = page.locator('[data-more-threads]');
      await more.scrollIntoViewIfNeeded();
      const again = view.button('Could not load more. Try again');
      await again.waitFor();
      assert.equal((await titles(view)).length, 20, 'those there stay');
      await view.world('allow', 'threads.more');
      await again.click();
      await eventually(async () => (await titles(view)).length >= 40, true, 'the next page');
      await page.locator('[data-thread-id]').last().scrollIntoViewIfNeeded();
      await eventually(async () => (await titles(view)).length, 60, 'all of them');
      await more.waitFor({ state: 'detached' });
    }
  );

  [
    ['', undefined],
    ...(process.env.MAIN_VIEW_TEST_BROWSER === 'webkit' ? [] : [[', on an iPad', IPAD]]),
  ].forEach(([on, screen]) => {
    check(
      `a thread opened at an old message shows nothing newer on the way, and is not read${on}`,
      { at, screen, world: longThread() },
      async (view) => {
        await view.message(PIER).waitFor();
        await watchBoxes(view);
        await goes(view, `/home/${LONG}/$box-301?thread=$box-1`);
        await view.page.locator('[data-older-placeholders]').waitFor();
        await view.sees(view.message('Box 301'));
        await view.page.waitForTimeout(1500);
        const seen = await boxesSeen(view);
        assert.ok(Math.max(...seen) < 400, `Box ${Math.max(...seen)} was in sight`);
        assert.equal(await threadReads(view), 0);
        await view.sees(view.message('Box 301'), 'it stays');
        // At its newest message it is read as ever.
        await view.button('Jump to Latest').click();
        await view.sees(view.message('Box 1000'));
        await eventually(() => threadReads(view), 1, 'read');
      }
    );
  });

  check(
    'a thread that looks for an old message can be shown at its newest instead',
    { at, world: longThread() },
    async (view) => {
      await view.message(PIER).waitFor();
      await view.world('hold', 'timeline.paginate');
      await goes(view, `/home/${LONG}/$box-301?thread=$box-1`);
      await eventually(async () => (await view.asked('timeline.paginate')).length > 0, true);
      await view.page.waitForTimeout(500);
      await view.wheel(-300);
      await view.page.waitForTimeout(300);
      assert.equal(await threadReads(view), 0);
      assert.equal(await view.page.locator('[data-message-id^="$box-"]').count(), 0);
      await view.button('Jump to Latest').click();
      await view.sees(view.message('Box 1000'));
      await eventually(() => threadReads(view), 1, 'read');
      await view.world('release', 'timeline.paginate');
      await view.page.waitForTimeout(1000);
      await view.sees(view.message('Box 1000'), 'it stays there');
    }
  );

  check(
    'the up arrow edits nothing while a thread looks for an old message',
    // On a phone or tablet the message box itself says what it edits.
    { at, phone: true, world: longThread(150, '@robin:example.org') },
    async (view) => {
      const edits = view.page.getByText('Editing Message');
      await view.message(PIER).waitFor();
      await view.world('hold', 'timeline.paginate');
      await goes(view, `/home/${LONG}/$box-301?thread=$box-1`);
      await eventually(async () => (await view.asked('timeline.paginate')).length > 0, true);
      await view.composer.click();
      await view.page.keyboard.press('ArrowUp');
      await view.page.waitForTimeout(500);
      assert.equal(await edits.count(), 0);
      await view.button('Jump to Latest').click();
      await view.sees(view.message('Box 1000'));
      await view.page.waitForTimeout(500);
      assert.equal(await edits.count(), 0, 'nor afterwards by itself');
      await view.composer.click();
      await view.page.keyboard.press('ArrowUp');
      await edits.waitFor();
      await view.world('release', 'timeline.paginate');
    }
  );

  check(
    'an old message that does not load is asked for again, and shown',
    { at, world: longThread(0) },
    async (view) => {
      await view.message(PIER).waitFor();
      await view.world('refuse', 'timeline.paginate');
      await goes(view, `/home/${LONG}/$box-301?thread=$box-1`);
      const again = view.button('Could not load older messages. Try again');
      await view.sees(again);
      assert.equal(await view.page.locator('[data-message-id^="$box-"]').count(), 0);
      await view.world('allow', 'timeline.paginate');
      await again.click();
      await view.sees(view.message('Box 301'));
      assert.equal(await threadReads(view), 0);
    }
  );

  [false, true].forEach((stops) =>
    check(
      `what a thread shows stays while an older message is looked for, and ${
        stops ? 'is read once that ends' : 'what comes is not read'
      }`,
      { at, world: longThread() },
      async (view) => {
        await view.message(PIER).waitFor();
        await goes(view, `/home/${LONG}?thread=$box-1`);
        await view.sees(view.message('Box 1000'));
        await eventually(() => threadReads(view), 1, 'read');
        await view.world('hold', 'timeline.paginate');
        const row = view.page.locator('[data-message-id="$box-999"]');
        await row.locator('[data-event-id="$box-301"]').first().click();
        await view.world('push', LONG, {
          id: '$box-1001',
          sender: ADA,
          text: 'Box 1001',
          threadRoot: '$box-1',
        });
        await view.sees(view.message('Box 1001'), 'what comes shows');
        await view.page.waitForTimeout(1500);
        assert.equal(await threadReads(view), 1);
        await view.sees(row, 'it stays');
        if (stops) await view.wheel(100);
        await view.world('release', 'timeline.paginate');
        if (stops) {
          await eventually(() => threadReads(view), 2, 'read');
          await view.sees(view.message('Box 1001'), 'it stays there');
        } else {
          await view.sees(view.message('Box 301'));
          assert.equal(await threadReads(view), 1);
        }
      }
    )
  );

  check('on a phone a thread is a page of its own', { at, phone: true }, async (view) => {
    const { page } = view;
    await view.message(PIER).waitFor();
    for (const reply of [ebb, nails, oak]) await view.world('push', HARBOR, reply);
    await view.button('Back').tap();
    await thread(view, '$order').getByRole('button').tap();
    await view.message('Oak or pine?').waitFor();
    await header(view).getByText('Harbor Plans', { exact: true }).waitFor();
    await view.sees(header(view));
    // Its own way back leads to the room, and no keyboard comes up.
    await view.button('Back to the room').tap();
    await header(view).waitFor({ state: 'detached' });
    await view.sees(view.message(ORDER));
    const writes = () => view.composer.evaluate((one) => one === document.activeElement);
    assert.equal(await writes(), false);
    // The phone's own Back as well.
    await view.button('Back').tap();
    await thread(view, '$tides').getByRole('button').tap();
    await view.message('And the ebb?').waitFor();
    await page.goBack();
    await header(view).waitFor({ state: 'detached' });
  });
});
