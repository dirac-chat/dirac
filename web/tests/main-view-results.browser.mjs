// What a search of messages finds and how it is asked, in the whole app on the
// mock backend: the rows on the full page and beside a room, what each kind of
// message shows, the way to it, and the page's field and filters.
import assert from 'node:assert/strict';
import { NOW, eventually, keepsBusy, mainViewSuite } from './support/mainView.mjs';
import { message, mxc, picture } from './support/mediaFiles.mjs';
import { fingerOn } from './support/touch.mjs';

const HARBOR = '!harbor:example.org';
const LEDGER = '!ledger:example.org';
const TRAIL = '!trail:example.org';
const ATTIC = '!attic:example.org';
const GUILD = '!guild:example.org';
const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const CLEO = '@cleo:example.org';
const FAR = '@far:other.example';
const LONG_NAME = 'Ledger of the harbor association and all of its many committees and friends';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** The rooms are encrypted, and all in this device's index. */
const inIndex = (...rooms) => [
  ...rooms.map((roomId) => ['change', roomId, { encrypted: true }]),
  ['indexRooms', rooms],
];

let minutes = 0;
/** What the index finds: a text, or whatever `content` says, each a minute older than the last. */
const found = (id, content, fields = {}) => {
  const { room = HARBOR, sender = ADA, ts, type = 'm.room.message', ...hit } = fields;
  minutes += 1;
  return {
    reactions: [],
    ...hit,
    event: {
      event_id: `$${id}`,
      room_id: room,
      sender,
      origin_server_ts: ts ?? NOW - minutes * MINUTE,
      type,
      content: typeof content === 'string' ? { msgtype: 'm.text', body: content } : content,
      ...(fields.unsigned ? { unsigned: fields.unsigned } : {}),
    },
  };
};

const onPage = (term = 'pier') => `/home/search/?term=${encodeURIComponent(term)}`;
const finds = (...hits) => ({
  at: onPage(),
  world: [...inIndex(HARBOR, LEDGER), ['setFindings', hits]],
});

const rowOf = (view, id) =>
  view.page.locator(`[data-testid="search-result"][data-event-id="$${id}"]`);
const rows = (view) =>
  view.page
    .getByTestId('search-result')
    .evaluateAll((all) => all.map((one) => one.getAttribute('data-event-id')));
const opens = (view, id) => rowOf(view, id).getByRole('button', { name: 'Open', exact: true });
/** The page's name above it: the list beside it has a link called the same. */
const title = (view) => view.page.locator('header').getByText('Message Search', { exact: true });
const field = (view) => view.page.getByPlaceholder('Search by keyword');
/** What a row reads, line by line. */
const reads = async (view, id) =>
  (await rowOf(view, id).innerText())
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
/** The words a row marks. */
const marked = (view, id) =>
  rowOf(view, id).evaluate((row) =>
    [...row.querySelectorAll('span')]
      .filter((span) => getComputedStyle(span).backgroundColor === 'rgb(255, 255, 0)')
      .map((span) => span.textContent)
  );
const address = (view) => decodeURIComponent(view.page.url().split('#')[1]);
const searches = async (view) => (await view.asked('search.messages')).length;

await mainViewSuite((check) => {
  check(
    'results stand under their room, with who wrote them and when',
    {
      at: onPage(),
      world: [
        ...inIndex(HARBOR, LEDGER),
        [
          'setFindings',
          [
            found('one', 'The pier is wet', { ts: NOW - 5 * MINUTE }),
            found('two', 'A longer pier', { sender: BRAM, ts: NOW - DAY }),
            found('three', 'Pier fees', { room: LEDGER, ts: NOW - 2 * DAY }),
            found('four', 'An old pier', { ts: NOW - 40 * DAY }),
          ],
        ],
      ],
    },
    async (view) => {
      await rowOf(view, 'four').waitFor();
      assert.deepEqual(await rows(view), ['$one', '$two', '$three', '$four']);
      const groups = await view.page
        .getByTestId('search-result-group')
        .evaluateAll((all) =>
          all.map((group) => [
            group.getAttribute('data-room-id'),
            group.innerText.includes('Harbor Plans') ? 'Harbor Plans' : 'Ledger',
            group.querySelectorAll('[data-testid="search-result"]').length,
          ])
        );
      assert.deepEqual(groups, [
        [HARBOR, 'Harbor Plans', 2],
        [LEDGER, 'Ledger', 1],
        [HARBOR, 'Harbor Plans', 1],
      ]);
      const text = async (id) => (await reads(view, id)).join(' ');
      // The names come with the rooms' members, a moment after the results.
      await rowOf(view, 'one').getByText('Ada Quill').waitFor();
      await rowOf(view, 'two').getByText('Bram Tenfold').waitFor();
      await rowOf(view, 'three').getByText('Ada Quill').waitFor();
      assert.match(await text('one'), /Ada Quill 02:55 PM Open The pier is wet$/);
      assert.match(await text('two'), /Bram Tenfold Yesterday 03:00 PM Open A longer pier$/);
      assert.match(await text('three'), /Ada Quill .*12.* 03:00 PM Open Pier fees$/);
      assert.deepEqual(await marked(view, 'two'), ['pier']);
      assert.deepEqual(await marked(view, 'three'), ['Pier'], 'however large its letters are');
    }
  );

  check(
    'beside a room a result has an arrow, and its way is called the same',
    {
      at: `/home/${TRAIL}?search=1&mode=unencrypted&term=pier`,
      world: [...inIndex(HARBOR), ['setFindings', [found('one', 'The pier is wet')]]],
    },
    async (view) => {
      const open = opens(view, 'one');
      await open.waitFor();
      assert.equal(await open.innerText(), '');
      assert.equal(await open.getAttribute('title'), 'Open');
      await open.click();
      await eventually(() => address(view).startsWith('/home/#harbor:example.org/$one'), true);
      await rowOf(view, 'one').waitFor();
    }
  );

  check(
    'each kind of message shows what it is',
    finds(
      found('file', { msgtype: 'm.file', body: 'plan.pdf' }),
      found('image', { msgtype: 'm.image', body: 'boat.png' }),
      found('video', { msgtype: 'm.video', body: 'tide.mp4' }),
      found('audio', { msgtype: 'm.audio', body: 'horn.ogg' }),
      found('place', { msgtype: 'm.location', body: 'The pier' }),
      found('sticker', { body: 'A gull' }, { type: 'm.sticker' }),
      found(
        'poll',
        {
          'm.poll': {
            question: { 'm.text': [{ body: 'Which pier?' }] },
            answers: ['North', 'East', 'South', 'West', 'Inner', 'Outer'].map((name) => ({
              'm.id': name,
              'm.text': [{ body: name }],
            })),
          },
        },
        { type: 'm.poll.start' }
      ),
      found('blank', {}, { type: 'org.matrix.msc3381.poll.start' }),
      found('other', {}, { type: 'org.example.tide' }),
      found('gone', {}, { unsigned: { redacted_because: { content: { reason: 'Twice' } } } }),
      found('edited', {
        msgtype: 'm.text',
        body: '* The new pier',
        'm.new_content': { msgtype: 'm.text', body: 'The new pier' },
      })
    ),
    async (view) => {
      await rowOf(view, 'edited').waitFor();
      const says = async (id, ...lines) =>
        assert.deepEqual((await reads(view, id)).slice(-lines.length), lines, id);
      await says('file', 'Open', 'File attachment', 'plan.pdf');
      await says('image', 'Open', 'Image attachment', 'boat.png');
      await says('video', 'Open', 'Video attachment', 'tide.mp4');
      await says('audio', 'Open', 'Audio attachment', 'horn.ogg');
      await says('place', 'Open', 'Location', 'The pier');
      await says('sticker', 'Open', 'Sticker', 'A gull');
      await says('poll', 'Open', 'Which pier?', 'North', 'East', 'South', 'West', 'Inner');
      await says('blank', 'Open', 'Poll');
      await says('other', 'Open', 'org.example.tide event');
      await says('gone', 'Open', 'This message has been deleted. Twice');
      await says('edited', 'Open', 'The new pier');
      assert.deepEqual(await marked(view, 'edited'), ['pier']);
    }
  );

  check(
    'a picture and a sticker with their file are shown, and the picture opens',
    {
      ...finds(
        found('image', {
          msgtype: 'm.image',
          body: 'boat.png',
          url: mxc('boat'),
          info: { mimetype: 'image/png', w: 64, h: 48 },
        }),
        found(
          'sticker',
          { body: 'A gull', url: mxc('gull'), info: { mimetype: 'image/png', w: 64, h: 64 } },
          { type: 'm.sticker' }
        )
      ),
      pictures: { boat: picture(64, 48), gull: picture(64, 64) },
    },
    async (view) => {
      const drawn = (id) =>
        rowOf(view, id).evaluate((row) =>
          [...row.querySelectorAll('img')].some((one) => one.complete && one.naturalWidth === 64)
        );
      await rowOf(view, 'sticker').waitFor();
      await eventually(() => drawn('image'), true, 'the picture');
      await eventually(() => drawn('sticker'), true, 'the sticker');
      // Nothing is left free below them but the edge of the card.
      const below = (id) =>
        rowOf(view, id).evaluate((row) => {
          const images = [...row.querySelectorAll('img')].map((one) => one.getBoundingClientRect());
          const lowest = Math.max(...images.map(({ bottom }) => bottom));
          return Math.round(row.getBoundingClientRect().bottom - lowest);
        });
      assert.equal(await below('image'), 16);
      assert.equal(await below('sticker'), 16);
      await rowOf(view, 'image').getByRole('button', { name: 'boat.png' }).click();
      const viewer = view.button('Close image viewer');
      await viewer.waitFor();
      await view.page.keyboard.press('Escape');
      await viewer.waitFor({ state: 'detached' });
      await rowOf(view, 'image').waitFor();
    }
  );

  check(
    'reactions the index counted stand below their message',
    {
      ...finds(
        found('one', 'The pier is wet', {
          reactions: [
            { key: '👍', count: 3, latest: NOW },
            { key: mxc('wave'), shortcode: 'wave', count: 2, latest: NOW },
            { key: mxc('nameless'), count: 1, latest: NOW },
          ],
        }),
        found('two', 'A dry pier')
      ),
      pictures: { wave: picture(16, 16), nameless: picture(16, 16) },
    },
    async (view) => {
      await rowOf(view, 'two').waitFor();
      const text = (await reads(view, 'one')).join(' ');
      assert.match(text, /The pier is wet 👍 3 :wave: 2 :custom: 1$/);
      await rowOf(view, 'one').getByRole('img', { name: 'wave' }).waitFor();
      assert.equal(await rowOf(view, 'one').getByRole('button').count(), 1, 'only "Open"');
      assert.match((await reads(view, 'two')).join(' '), /A dry pier$/);
    }
  );

  check(
    'a new name and a new picture of who wrote a result come without another search',
    {
      at: onPage(),
      pictures: { first: picture(32, 32), second: picture(32, 32, [200, 60, 40]) },
      world: [
        ...inIndex(HARBOR),
        ['changeMember', HARBOR, ADA, { avatarUrl: mxc('first') }],
        ['setFindings', [found('one', 'The pier')]],
      ],
    },
    async (view) => {
      const row = rowOf(view, 'one');
      const shown = (name) => row.locator(`img[alt="${name}"][data-image-loaded]`);
      await shown('Ada Quill').waitFor();
      const first = await shown('Ada Quill').getAttribute('src');
      const before = await searches(view);
      await view.world('changeMember', HARBOR, ADA, {
        displayName: 'Ada North',
        avatarUrl: mxc('second'),
      });
      await row.getByText('Ada North', { exact: true }).waitFor();
      const isNew = async () => (await shown('Ada North').getAttribute('src')) !== first;
      await eventually(isNew, true, 'the new picture');
      await view.world('changeMember', HARBOR, ADA, { avatarUrl: undefined });
      await row.locator('img[alt="Ada North"]').waitFor({ state: 'detached' });
      assert.equal(await searches(view), before);
    }
  );

  check(
    'two people of one name have their IDs beside it',
    {
      at: onPage(),
      world: [
        ...inIndex(HARBOR, LEDGER),
        ...[ADA, BRAM].map((userId) => [
          'changeMember',
          HARBOR,
          userId,
          { displayName: 'Ada Quill', nameAmbiguous: true },
        ]),
        ['setFindings', [found('one', 'The pier'), found('two', 'Our pier', { sender: BRAM })]],
      ],
    },
    async (view) => {
      await rowOf(view, 'one').locator(`[data-id-beside="${ADA}"]`).waitFor();
      await rowOf(view, 'two').locator(`[data-id-beside="${BRAM}"]`).waitFor();
    }
  );

  for (const [where, at, phone] of [
    ['on the page', onPage(), false],
    ['beside a room', `/home/${TRAIL}?search=1&mode=unencrypted&term=pier`, false],
    ['on a phone', onPage(), true],
  ]) {
    check(
      `the icon of a role stays beside a long name that two people have, ${where}`,
      {
        at,
        phone,
        world: [
          ...inIndex(HARBOR),
          ['change', HARBOR, {}, { powerLevels: { users: { [ADA]: 100 } } }],
          [
            'setState',
            HARBOR,
            'in.cinny.room.power_level_tags',
            '',
            { 100: { name: 'Harbor Master', icon: { key: '⚓' } } },
          ],
          [
            'changeMember',
            HARBOR,
            ADA,
            { displayName: LONG_NAME.repeat(3), nameAmbiguous: true, powerLevel: 100 },
          ],
          ['setFindings', [found('one', 'The pier')]],
        ],
      },
      async (view) => {
        const row = rowOf(view, 'one');
        const icon = row.getByRole('img', { name: 'Harbor Master' });
        await icon.waitFor();
        const id = row.locator(`[data-id-beside="${ADA}"]`);
        await id.waitFor();
        const boxes = async () => {
          const [name, sign, below] = await Promise.all(
            [row.getByText(LONG_NAME).first(), icon, id].map((one) => one.boundingBox())
          );
          return { name, sign, below };
        };
        const { name, sign, below } = await boxes();
        assert.equal(Math.round(sign.x - name.x - name.width), 8, 'right after the name');
        const off = sign.y + sign.height / 2 - (name.y + name.height / 2);
        assert.ok(Math.abs(off) < 1, `${off} px from the middle of the name`);
        assert.ok(below.y >= name.y + name.height - 1, 'the ID goes on below');
      }
    );
  }

  check(
    'a member and a stranger of one name both have their IDs beside it',
    {
      at: onPage(),
      world: [
        ...inIndex(HARBOR),
        ['changeMember', HARBOR, ADA, { displayName: 'far' }],
        ['setFindings', [found('one', 'The pier'), found('two', 'Our pier', { sender: FAR })]],
      ],
    },
    async (view) => {
      await rowOf(view, 'one').locator(`[data-id-beside="${ADA}"]`).waitFor();
      await rowOf(view, 'two').locator(`[data-id-beside="${FAR}"]`).waitFor();
    }
  );

  check(
    'on a phone a long room name leaves "Mark as read" its width',
    {
      at: '/home/',
      phone: true,
      world: [
        ['change', LEDGER, { name: LONG_NAME }],
        ['push', LEDGER, message('unread', { msgtype: 'm.text', body: 'The fees are due' })],
      ],
    },
    async (view) => {
      const { page } = view;
      await view.world('setNotified', [[{ roomId: LEDGER, id: '$unread' }]]);
      await page.evaluate(() => {
        window.location.hash = '#/home/notifications/';
      });
      const act = page.getByRole('button', { name: `Mark as read: ${LONG_NAME}` });
      const { x, width } = await view.atRest(act);
      const words = await act.getByText('Mark as read').evaluate((text) => {
        const range = document.createRange();
        range.selectNodeContents(text);
        return [range.getClientRects().length, range.getBoundingClientRect().width];
      });
      assert.equal(words[0], 1, 'in one line');
      assert.ok(width > words[1], `${width} for words of ${words[1]}`);
      assert.ok(x + width <= 390, `within the window: ${x + width}`);
    }
  );

  /** An edit of a message, as a search gives one whose message it could not look up. */
  const editOf = (eventId) =>
    found('edit', {
      msgtype: 'm.text',
      body: '* The pier',
      'm.new_content': { msgtype: 'm.text', body: 'The pier' },
      'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
    });
  const inThread = (body) => ({
    msgtype: 'm.text',
    body,
    'm.relates_to': { rel_type: 'm.thread', event_id: '$planks' },
  });
  /** What a room says of a message that starts a thread; the index does not. */
  const starts = (roomId, id) => [
    'patch',
    roomId,
    id,
    { threadSummary: { count: 2, latest: { t: 'unavailable' } } },
  ];
  [
    { what: 'a message', hit: found('order', 'The pier'), leads: '$order' },
    {
      what: 'one that starts a thread, as its room alone knows',
      hit: found('planks', 'The pier'),
      world: [starts(HARBOR, '$planks')],
      leads: '$planks',
      thread: '$planks',
    },
    {
      what: 'an edit of one that starts a thread',
      hit: editOf('$planks'),
      world: [starts(HARBOR, '$planks')],
      leads: '$planks',
      thread: '$planks',
    },
    {
      what: 'one in a thread',
      hit: found('inside', inThread('The pier')),
      world: [['push', HARBOR, message('inside', inThread('Inside'), { threadRoot: '$planks' })]],
      leads: '$inside',
      thread: '$planks',
    },
    {
      what: 'one that starts a thread',
      hit: found('planks', 'The pier', {
        unsigned: { 'm.relations': { 'm.thread': { count: 2 } } },
      }),
      leads: '$planks',
      thread: '$planks',
    },
    { what: 'an edit', hit: editOf('$order'), leads: '$order' },
    {
      what: 'an edit of one in a thread',
      hit: editOf('$inside'),
      world: [['push', HARBOR, message('inside', inThread('Inside'), { threadRoot: '$planks' })]],
      leads: '$inside',
      thread: '$planks',
    },
    {
      what: 'an edit whose message cannot be read',
      hit: editOf('$order'),
      world: [['refuse', 'event.raw']],
      leads: '$order',
    },
  ].forEach(({ what, hit, world = [], leads, thread = null }) => {
    check(
      `Open goes to ${what}`,
      { at: onPage(), world: [...inIndex(HARBOR), ...world, ['setFindings', [hit]]] },
      async (view) => {
        const id = hit.event.event_id.slice(1);
        await opens(view, id).click();
        const place = () => {
          const [path, query] = address(view).split('?');
          return [path.replace(/\/$/, ''), new URLSearchParams(query).get('thread')];
        };
        await eventually(place, [`/home/#harbor:example.org/${leads}`, thread]);
        await view.page.goBack();
        await rowOf(view, id).waitFor();
      }
    );
  });

  check(
    'one that its thread does not hold is shown in the room, and Back leads to the results',
    {
      at: onPage(),
      world: [...inIndex(HARBOR), ['setFindings', [found('order', inThread('The pier'))]]],
    },
    async (view) => {
      await opens(view, 'order').click();
      await view.message('See you at the pier').waitFor();
      await eventually(() => address(view).replace(/\/$/, ''), '/home/#harbor:example.org/$order');
      await view.page.goBack();
      await rowOf(view, 'order').waitFor();
      await view.page.waitForTimeout(500);
      assert.equal(await rowOf(view, 'order').count(), 1);
    }
  );

  [`/home/search/?term=note`, `/home/${TRAIL}?search=1&mode=encrypted&term=note`].forEach((at) =>
    check(
      `an old message that starts a thread opens there, without the room before it: ${at}`,
      {
        at,
        world: [
          ...inIndex(TRAIL),
          ['setFindings', [found('note-7', 'Trail note 7', { room: TRAIL })]],
          starts(TRAIL, '$note-7'),
        ],
      },
      async (view) => {
        const { page } = view;
        // Asked of every encrypted room that is opened.
        if (at.includes('search=1')) await view.button('Keep off').click();
        await page.evaluate(() => {
          window.roomShown = 0;
          const look = () => {
            const words = document.querySelector('[data-testid="timeline"]')?.innerText ?? '';
            const threaded = new URLSearchParams(location.hash.split('?')[1]).has('thread');
            if (/Trail note 8\b/.test(words) && !threaded) window.roomShown += 1;
            requestAnimationFrame(look);
          };
          requestAnimationFrame(look);
        });
        const button = page.locator('[data-event-id="$note-7"]').getByRole('button', {
          name: 'Open',
          exact: true,
        });
        await button.click();
        await eventually(
          () => new URL(page.url().replace('#', '')).searchParams.get('thread'),
          '$note-7'
        );
        await view.message('Trail note 7').waitFor();
        await page.waitForTimeout(300);
        assert.equal(await view.message('Trail note 8').count(), 0);
        assert.equal(await page.evaluate(() => window.roomShown), 0, 'frames of the room');
        // Nothing was asked for it but the room's own reading.
        assert.deepEqual(await view.asked('event.raw'), []);
        await page.goBack();
        await button.waitFor();
        assert.ok(!address(view).includes('thread='));
      }
    )
  );

  check(
    'a message that is open in its room already opens in the thread it starts',
    {
      at: `/home/${HARBOR}/$planks?search=1&mode=encrypted&term=pier`,
      world: [
        ...inIndex(HARBOR),
        ['setFindings', [found('planks', 'The pier')]],
        starts(HARBOR, '$planks'),
      ],
    },
    async (view) => {
      await view.button('Keep off').click();
      await view.message('Two berths need planks').waitFor();
      await opens(view, 'planks').waitFor();
      await view.page.waitForTimeout(300);
      assert.ok(!address(view).includes('thread='), 'its own address asks for no thread');
      await opens(view, 'planks').click();
      await view.page.getByTestId('thread-header').waitFor();
      assert.match(address(view), /thread=\$planks/);
    }
  );

  /** The Trail's messages, more than it loads by itself as it opens. */
  const longTrail = [
    'history',
    TRAIL,
    Array.from({ length: 600 }, (_, index) => ({
      id: `$note-${index + 1}`,
      sender: ADA,
      text: `Trail note ${index + 1}`,
      ts: NOW - (601 - index) * 60 * MINUTE,
    })),
    60,
  ];
  /** Beside its room, "Open" of an old message that starts a thread, which is read slowly. */
  const slowly = {
    at: `/home/${TRAIL}?search=1&mode=encrypted&term=note`,
    world: [
      ...inIndex(TRAIL),
      ['setFindings', [found('note-7', 'Trail note 7', { room: TRAIL })]],
      longTrail,
      starts(TRAIL, '$note-7'),
    ],
  };
  const openSlowly = async (view, id = 'note-7') => {
    await view.button('Keep off').click();
    await view.message('Trail note 600').waitFor();
    await view.world('holdTimelines');
    await opens(view, id).click();
    await eventually(() => view.world('timesAsked', `$${id}`), 1).catch(async (error) => {
      // After enough of them the room has the message without asking for it.
      const pages = (await view.asked('timeline.paginate')).length;
      throw new Error(`${pages} pages of older messages, at ${address(view)}`, { cause: error });
    });
    await view.page.waitForTimeout(300);
    assert.ok(address(view).includes(`/$${id}`), address(view));
    assert.ok(!address(view).includes('thread='), address(view));
  };
  /** Chooses the Attic, a room in two spaces: which one it opens in is looked up until `releaseRoom`. */
  const chooseAttic = async (view) => {
    const { page } = view;
    const inSpace = (roomId) => ({
      roomId,
      children: [{ roomId: ATTIC, via: [], suggested: false, ts: 1 }],
    });
    await view.world('setSpaces', ['!guild:example.org', '!crafts:example.org'].map(inSpace));
    // Home does not list it any more: the app knows of the spaces.
    await page.locator(`[data-room-id="${ATTIC}"]`).waitFor({ state: 'detached' });
    await view.world('holdRoom', ATTIC);
    await page.keyboard.press('ControlOrMeta+k');
    const box = page.getByPlaceholder('Search rooms, direct chats and spaces by name');
    await box.fill('attic');
    await page.locator(`button[data-room-id="${ATTIC}"]`).waitFor();
    await page.keyboard.press('Enter');
    await box.waitFor({ state: 'detached' });
    await page.waitForTimeout(200);
  };

  check('a room chosen while the message is still read is gone to', slowly, async (view) => {
    await openSlowly(view);
    await chooseAttic(view);
    assert.ok(address(view).includes('/$note-7'), 'which space it opens in is still looked up');
    await view.world('releaseTimelines');
    await view.page.waitForTimeout(500);
    assert.ok(!address(view).includes('thread='), address(view));
    await view.world('releaseRoom', ATTIC);
    await view.message('Boxes are upstairs').waitFor();
    await view.page.goBack();
    await eventually(() => address(view).includes('/$note-7'), true);
  });

  check(
    'a room chosen while a message that is gone is still looked for is gone to',
    {
      ...slowly,
      world: [
        ...inIndex(TRAIL),
        longTrail,
        ['setFindings', [found('lost', 'Trail note lost', { room: TRAIL })]],
      ],
    },
    async (view) => {
      const { page } = view;
      await openSlowly(view, 'lost');
      await chooseAttic(view);
      await view.world('releaseTimelines');
      // Asked for once, and not again and again as long as the room is left.
      await page.waitForTimeout(1500);
      assert.equal(await view.world('timesAsked', '$lost'), 1);
      assert.ok(address(view).includes('/$lost'), address(view));
      await view.world('releaseRoom', ATTIC);
      await view.message('Boxes are upstairs').waitFor();
      assert.equal(await view.world('timesAsked', '$lost'), 1);
      // Back to it, the room gives way to its latest messages as ever.
      await page.goBack();
      await view.message('Trail note 600').waitFor();
      await eventually(() => address(view).includes('/$lost'), false);
      await page.waitForTimeout(500);
      assert.equal(await view.world('timesAsked', '$lost'), 2);
    }
  );

  check(
    'a room chosen while a thread is searched for a message it does not hold is gone to',
    {
      ...slowly,
      world: [
        ...inIndex(TRAIL),
        longTrail,
        [
          'setFindings',
          [
            found(
              'note-600',
              {
                msgtype: 'm.text',
                body: 'Trail note 600',
                'm.relates_to': { rel_type: 'm.thread', event_id: '$note-7' },
              },
              { room: TRAIL }
            ),
          ],
        ],
      ],
    },
    async (view) => {
      const { page } = view;
      const inTheThread = () => address(view).includes('thread=$note-7');
      await view.button('Keep off').click();
      await view.message('Trail note 600').waitFor();
      await view.world('holdTimelines');
      await opens(view, 'note-600').click();
      await eventually(inTheThread, true);
      await chooseAttic(view);
      await view.world('releaseTimelines');
      // Shorter than a room is looked up for before it opens in any case.
      await page.waitForTimeout(1500);
      assert.ok(inTheThread(), address(view));
      await view.world('releaseRoom', ATTIC);
      await view.message('Boxes are upstairs').waitFor();
      // Back in the thread, the room takes its place as ever.
      await page.goBack();
      await eventually(inTheThread, false);
      assert.ok(address(view).includes('/$note-600'), address(view));
    }
  );

  check('whoever writes while the message is still read stays there', slowly, async (view) => {
    await openSlowly(view);
    await view.composer.click();
    await view.page.keyboard.type('Half a word');
    await view.world('releaseTimelines');
    await view.message('Trail note 8').waitFor();
    await view.page.waitForTimeout(300);
    assert.ok(!address(view).includes('thread='), address(view));
    assert.equal(await view.composer.innerText(), 'Half a word');
  });

  // The app itself puts the first letter into the box there.
  check(
    'so does whoever types a letter outside the box, on an iPad',
    {
      ...slowly,
      screen: {
        hasTouch: true,
        userAgent:
          'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
      },
    },
    async (view) => {
      await openSlowly(view);
      await view.page.keyboard.press('h');
      await eventually(() => view.composer.innerText(), 'h');
      await view.world('releaseTimelines');
      await view.message('Trail note 8').waitFor();
      await view.page.waitForTimeout(300);
      assert.ok(!address(view).includes('thread='), address(view));
    }
  );

  check('Open again leaves the thread as it is', slowly, async (view) => {
    const { page } = view;
    await openSlowly(view);
    await view.world('releaseTimelines');
    await eventually(() => address(view).includes('thread=$note-7'), true);
    await view.message('Trail note 7').waitFor();
    await page.evaluate(() => {
      window.roomShown = 0;
      const look = () => {
        if (!location.hash.includes('thread=')) window.roomShown += 1;
        requestAnimationFrame(look);
      };
      look();
    });
    const entries = await page.evaluate(() => history.length);
    await opens(view, 'note-7').click();
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => window.roomShown), 0);
    assert.equal(await page.evaluate(() => history.length), entries);
    assert.ok(address(view).includes('thread=$note-7'), address(view));
  });

  check(
    'a message opened stays in the room when a thread starts at it later',
    { at: onPage(), world: [...inIndex(HARBOR), ['setFindings', [found('planks', 'The pier')]]] },
    async (view) => {
      await opens(view, 'planks').click();
      await view.message('Two berths need planks').waitFor();
      await view.world(...starts(HARBOR, '$planks'));
      await view.page.locator('[data-thread-root="$planks"]').waitFor();
      await view.page.waitForTimeout(300);
      assert.ok(!address(view).includes('thread='), address(view));
    }
  );

  check(
    'an edit whose message is read slowly takes nobody back who went elsewhere',
    {
      at: `/home/${TRAIL}?search=1&mode=unencrypted&term=pier`,
      world: [...inIndex(HARBOR), ['setFindings', [editOf('$order')]], ['hold', 'event.raw']],
    },
    async (view) => {
      await opens(view, 'edit').click();
      await eventually(async () => (await view.asked('event.raw')).length, 1);
      await view.openRoom('Attic');
      await view.message('Boxes are upstairs').waitFor();
      const there = address(view);
      await view.world('release', 'event.raw');
      await view.page.waitForTimeout(500);
      assert.equal(address(view), there);
    }
  );

  check(
    'of two results opened one after the other the last is gone to',
    {
      at: onPage(),
      world: [
        ...inIndex(HARBOR),
        ['setFindings', [editOf('$order'), found('planks', 'Our pier')]],
        ['hold', 'event.raw'],
      ],
    },
    async (view) => {
      await opens(view, 'edit').click();
      await opens(view, 'planks').click();
      await eventually(() => address(view).startsWith('/home/#harbor:example.org/$planks'), true);
      await view.world('release', 'event.raw');
      await view.page.waitForTimeout(500);
      assert.ok(address(view).startsWith('/home/#harbor:example.org/$planks'), address(view));
    }
  );

  check(
    'a result quotes what it answers, and the quote leads there',
    finds(
      found('answer', {
        msgtype: 'm.text',
        body: 'At the pier',
        'm.relates_to': { 'm.in_reply_to': { event_id: '$order' } },
      }),
      found('threaded', {
        msgtype: 'm.text',
        body: 'On the pier',
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: '$planks',
          'm.in_reply_to': { event_id: '$third' },
        },
      }),
      found('fallback', {
        msgtype: 'm.text',
        body: 'Under the pier',
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: '$planks',
          is_falling_back: true,
          'm.in_reply_to': { event_id: '$third' },
        },
      })
    ),
    async (view) => {
      const quote = (id, words) => rowOf(view, id).getByRole('button', { name: words });
      await quote('answer', /Robin Vale.*I can order the planks/s).waitFor();
      await quote('threaded', /Bram Tenfold.*The third one is fine/s).waitFor();
      await rowOf(view, 'threaded').getByRole('button', { name: 'Thread' }).waitFor();
      assert.equal(await rowOf(view, 'answer').getByText('Thread', { exact: true }).count(), 0);
      assert.equal(await rowOf(view, 'fallback').getByRole('button').count(), 1, 'only "Open"');
      await quote('answer', /I can order/).click();
      await eventually(() => address(view).startsWith('/home/#harbor:example.org/$order'), true);
    }
  );

  check(
    'a quote on its way keeps its place, and one that is not there says so',
    {
      at: onPage(),
      world: [
        ...inIndex(HARBOR),
        [
          'setFindings',
          [
            found('answer', {
              msgtype: 'm.text',
              body: 'At the pier',
              'm.relates_to': { 'm.in_reply_to': { event_id: '$order' } },
            }),
            found('lost', {
              msgtype: 'm.text',
              body: 'No pier',
              'm.relates_to': { 'm.in_reply_to': { event_id: '$nowhere' } },
            }),
          ],
        ],
        ['hold', 'event.item'],
      ],
    },
    async (view) => {
      const waiting = rowOf(view, 'answer').getByRole('button', { name: 'Go to original message' });
      await waiting.waitFor();
      const before = await view.atRest(rowOf(view, 'answer'));
      await view.world('release', 'event.item');
      await rowOf(view, 'answer').getByText('I can order the planks').waitFor();
      await rowOf(view, 'lost').getByText('Preview unavailable').waitFor();
      const after = await view.atRest(rowOf(view, 'answer'));
      assert.ok(Math.abs(after.height - before.height) <= 1, `${before.height} ${after.height}`);
    }
  );

  check(
    'nothing of somebody ignored is quoted',
    {
      at: onPage(),
      world: [
        ...inIndex(HARBOR),
        [
          'setFindings',
          [
            found('answer', {
              msgtype: 'm.text',
              body: 'At the pier',
              'm.relates_to': { 'm.in_reply_to': { event_id: '$planks' } },
            }),
          ],
        ],
      ],
    },
    async (view) => {
      const row = rowOf(view, 'answer');
      await row.getByText('Two berths need planks').waitFor();
      const ignore = (users) =>
        view.world('setAccountData', 'm.ignored_user_list', { ignored_users: users });
      await ignore({ [BRAM]: {} });
      await row.getByText('Preview unavailable').waitFor();
      assert.equal(await row.getByText('Two berths need planks').count(), 0);
      await ignore({});
      await row.getByText('Two berths need planks').waitFor();
    }
  );

  check(
    'words in quotation marks are marked without them',
    {
      at: onPage('"wet pier" “old”'),
      world: [...inIndex(HARBOR), ['setFindings', [found('one', 'The old and wet pier')]]],
    },
    async (view) => {
      await rowOf(view, 'one').waitFor();
      assert.deepEqual(await marked(view, 'one'), ['old', 'wet', 'pier']);
    }
  );

  check(
    'with developer tools a right click on Open copies what is known of the result',
    { ...finds(found('one', 'The pier is wet')), settings: { developerTools: true } },
    async (view) => {
      const open = opens(view, 'one');
      const item = view.over.getByRole('button', { name: 'Copy Debug Data' });
      await open.click({ button: 'right' });
      await item.waitFor();
      await view.page.keyboard.press('Escape');
      await item.waitFor({ state: 'detached' });
      await open.click({ button: 'right' });
      await item.click();
      await item.waitFor({ state: 'detached' });
      await eventually(() => view.page.evaluate(() => typeof window.copied), 'string');
      const copy = JSON.parse(await view.page.evaluate(() => window.copied));
      assert.deepEqual(
        [copy.roomId, copy.roomName, copy.eventId, copy.mainEventId, copy.openThreadRootId],
        [HARBOR, 'Harbor Plans', '$one', '$one', null]
      );
      assert.deepEqual([copy.searchTerm, copy.highlights], ['pier', ['pier']]);
      assert.equal(copy.event.content.body, 'The pier is wet');
      assert.ok(address(view).startsWith('/home/search/'), 'and nothing is opened');
    }
  );

  check(
    'with developer tools a long press on Open offers the same, and opens nothing',
    {
      ...finds(found('one', 'The pier is wet')),
      phone: true,
      settings: { developerTools: true },
    },
    async (view) => {
      const { page } = view;
      const open = opens(view, 'one');
      await open.waitFor();
      const box = await view.atRest(open);
      const at = [box.x + box.width / 2, box.y + box.height / 2];
      const touch = await fingerOn(page);
      await touch('touchStart', at);
      // No browser of the tests asks for a menu by itself while a finger stays: a phone's does.
      const taken = await open.evaluate(
        (button, [clientX, clientY]) =>
          !button.dispatchEvent(
            new PointerEvent('contextmenu', {
              bubbles: true,
              cancelable: true,
              pointerType: 'touch',
              clientX,
              clientY,
            })
          ),
        at
      );
      assert.ok(taken, "the browser's own menu does not come as well");
      const item = page.getByRole('button', { name: 'Copy Debug Data' });
      await item.waitFor();
      await touch('touchCancel');
      await page.waitForTimeout(400);
      assert.ok(address(view).startsWith('/home/search/'), address(view));
      await item.tap();
      await item.waitFor({ state: 'detached' });
      await eventually(() => page.evaluate(() => typeof window.copied), 'string');
    }
  );

  check(
    'without developer tools a right click on Open offers nothing',
    finds(found('one', 'The pier is wet')),
    async (view) => {
      await opens(view, 'one').click({ button: 'right' });
      await view.page.waitForTimeout(300);
      assert.equal(await view.page.getByText('Copy Debug Data').count(), 0);
    }
  );

  check(
    'more results come as the page is scrolled to its end',
    {
      at: onPage(),
      world: [
        ...inIndex(HARBOR),
        [
          'setFindings',
          Array.from({ length: 20 }, (_, index) => found(`first-${index}`, `Pier ${index}`)),
          [found('last', 'The last pier')],
        ],
      ],
    },
    async (view) => {
      await rowOf(view, 'first-0').hover();
      const before = await view.page.getByTestId('search-result-count').first().innerText();
      assert.match(before, /^2[01]\+? results$/);
      await eventually(
        async () => {
          await view.page.mouse.wheel(0, 1500);
          return rowOf(view, 'last').count();
        },
        1,
        'the last page'
      );
      await view.page.getByText('21 results', { exact: true }).waitFor();
    }
  );

  // --- The page ------------------------------------------------------------

  check(
    'the field sends what is typed, trimmed, and nothing for blanks',
    { at: '/home/search/', world: inIndex(HARBOR) },
    async (view) => {
      const { page } = view;
      await page.getByRole('heading', { name: /Search Messages/ }).waitFor();
      await title(view).waitFor();
      await eventually(
        () => field(view).evaluate((input) => input === document.activeElement),
        true,
        'a new search has the focus'
      );
      await field(view).fill('   ');
      await field(view).press('Enter');
      await view.button('Enter').click();
      assert.equal(await searches(view), 0);
      assert.equal(address(view), '/home/search/');
      await field(view).fill('  pier  ');
      await view.button('Enter').click();
      await page.getByText('Results for "pier"').waitFor();
      assert.equal(await field(view).inputValue(), '  pier  ', 'what is typed is left alone');
      assert.equal(new URLSearchParams(address(view).split('?')[1]).get('term'), 'pier');
      assert.equal((await view.asked('search.messages'))[0].terms, 'pier');
      assert.equal(await view.button('Enter').count(), 0);
    }
  );

  check(
    'Clear empties the field and keeps the filters, also over words not sent',
    { at: `${onPage()}&senders=${encodeURIComponent(ADA)}`, world: inIndex(HARBOR) },
    async (view) => {
      await view.page.getByText('Results for "pier"').waitFor();
      assert.equal(await field(view).inputValue(), 'pier');
      await field(view).fill('something else');
      await view.button('Clear').click();
      await eventually(() => field(view).inputValue(), '');
      await view.button('Enter').waitFor();
      const query = new URLSearchParams(address(view).split('?')[1]);
      assert.deepEqual([query.get('term'), query.get('senders')], [null, ADA]);
      await view.page.goBack();
      await eventually(() => field(view).inputValue(), 'pier', 'Back brings the words back');
    }
  );

  check(
    'Back and Forward show their words, but not over what is being typed',
    { at: '/home/search/', world: inIndex(HARBOR) },
    async (view) => {
      const { page } = view;
      const ask = async (words) => {
        await field(view).fill(words);
        await field(view).press('Enter');
        await page.getByText(`Results for "${words}"`).waitFor();
      };
      await ask('pier');
      await ask('planks');
      await page.goBack();
      await page.getByText('Results for "pier"').waitFor();
      await eventually(() => field(view).inputValue(), 'pier');
      await page.goForward();
      await page.getByText('Results for "planks"').waitFor();
      await eventually(() => field(view).inputValue(), 'planks');
      await field(view).fill('half a wo');
      await page.goBack();
      await page.getByText('Results for "pier"').waitFor();
      assert.equal(await field(view).inputValue(), 'half a wo');
    }
  );

  check(
    'Back before the words sent are searched shows those of the address',
    { at: onPage(), world: inIndex(HARBOR), before: keepsBusy },
    async (view) => {
      const { page } = view;
      await page.getByText('Results for "pier"').waitFor();
      const step = (busy) => page.evaluate((now) => window.busy(now), busy);
      await step(true);
      await field(view).fill('planks');
      await field(view).press('Enter');
      await eventually(() => address(view).includes('term=planks'), true);
      const drawn = await page.getByText('Results for "planks"').count();
      await page.evaluate(() => window.history.back());
      await eventually(() => address(view).includes('term=pier'), true);
      await step(false);
      assert.equal(drawn, 0, 'the page had not drawn it');
      await eventually(() => field(view).inputValue(), 'pier');
      await page.waitForTimeout(300);
      assert.equal(await field(view).inputValue(), 'pier');
    }
  );

  check(
    'the page has its title as a heading, and the field its label',
    { at: '/home/search/', world: inIndex(HARBOR) },
    async (view) => {
      await view.page.getByRole('heading', { name: 'Message Search', level: 1 }).waitFor();
      await view.page.getByRole('textbox', { name: 'Search', exact: true }).waitFor();
      await view.page.locator('label').getByText('Search', { exact: true }).click();
      assert.ok(await field(view).evaluate((input) => input === document.activeElement));
    }
  );

  check(
    'the filters stand open until something is searched, then fold into a row',
    { at: '/home/search/', world: inIndex(HARBOR) },
    async (view) => {
      const { page } = view;
      const open = page.getByTestId('search-page-filters');
      const folded = page.getByTestId('search-page-controls');
      const inWindow = page.getByTestId('search-page-filters-window');
      await open.waitFor();
      assert.equal(await folded.count(), 0);
      await field(view).fill('pier');
      await field(view).press('Enter');
      await folded.waitFor();
      assert.equal(await open.count(), 0);
      await folded.getByRole('button', { name: /^Filters/ }).click();
      await inWindow.waitFor();
      await inWindow.getByRole('button', { name: 'Done', exact: true }).click();
      await inWindow.waitFor({ state: 'detached' });
      await view.button('Clear').click();
      await open.waitFor();
    }
  );

  [
    { where: 'on the page', at: onPage(), row: 'search-page-controls' },
    {
      where: 'beside a room',
      at: `/home/${TRAIL}?search=1&mode=unencrypted&term=pier`,
      row: 'side-search-controls',
    },
  ].forEach(({ where, at, row }) => {
    check(
      `${where} a room that becomes encrypted is searched and ordered as one at once`,
      { at, world: [['setFindings', [found('one', 'The pier is wet')]]] },
      async (view) => {
        const { page, over } = view;
        const order = page.getByTestId(row).getByRole('button', { name: 'Newest' });
        const oldest = over.getByRole('button', { name: 'Oldest', exact: true });
        await order.click();
        await over.getByRole('button', { name: 'Relevance' }).waitFor();
        assert.equal(await oldest.count(), 0);
        await page.keyboard.press('Escape');
        await over.getByRole('button', { name: 'Relevance' }).waitFor({ state: 'detached' });
        assert.equal(await searches(view), 0);
        await view.world('change', HARBOR, { encrypted: true });
        await order.click();
        await oldest.waitFor();
        await over.getByText(/only searches encrypted rooms/).waitFor();
        await over.getByText(/alternate between encrypted and unencrypted/).waitFor();
        await page.keyboard.press('Escape');
        await page.getByText('1 encrypted room is not indexed on this device.').waitFor();
        await view.world('indexRooms', [HARBOR]);
        await rowOf(view, 'one').waitFor();
      }
    );
  });

  check(
    'the page of a space searches the rooms in it and in its spaces',
    {
      at: `/${GUILD}/search/?term=pier`,
      world: inIndex('!looms:example.org', '!kilns:example.org', HARBOR),
    },
    async (view) => {
      await eventually(async () => (await searches(view)) > 0, true);
      const [{ rooms }] = await view.asked('search.messages');
      assert.deepEqual([...rooms].sort(), ['!kilns:example.org', '!looms:example.org']);
      await title(view).waitFor();
      await view.page.getByTestId('search-page-controls').getByRole('button').first().click();
      await view.page
        .getByTestId('search-page-filters-window')
        .getByText('All of Makers Guild')
        .waitFor();
    }
  );

  check(
    'on a phone the keyboard goes once words are sent, and Back shows the list',
    { at: '/home/search/', phone: true, world: inIndex(HARBOR) },
    async (view) => {
      const { page } = view;
      await field(view).fill('pier');
      await field(view).press('Enter');
      await page.getByText('Results for "pier"').waitFor();
      assert.equal(await field(view).evaluate((input) => input === document.activeElement), false);
      await view.button('Back').click();
      await view.sees(view.button('Find a room'));
    }
  );

  check(
    'a search that has its words does not take the focus',
    finds(found('one', 'The pier', { sender: CLEO })),
    async (view) => {
      await rowOf(view, 'one').waitFor();
      assert.equal(await field(view).evaluate((input) => input === document.activeElement), false);
    }
  );
});
