// The start page in the whole app, on the mock backend: what stands beside the
// room list while no room is open. Its two groups and their order while one
// looks, what a last message says, and the ways to begin for a new account.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { unevenButtons } from './support/unevenButtons.mjs';

const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const CLEO = '@cleo:example.org';
const ME = '@robin:example.org';
const ATTIC = '!attic:example.org';
const GARDEN = '!garden:example.org';
const HARBOR = '!harbor:example.org';
const TRAIL = '!trail:example.org';
const IDS = ['ada', 'attic', 'dov', 'garden', 'harbor', 'kilns', 'ledger', 'looms', 'notices'];
const NAMES = {
  [ADA]: 'Ada Quill',
  [BRAM]: 'Bram Tenfold',
  [CLEO]: 'Cleo Marsh',
  '@dov:example.org': 'Dov Ashby',
  '@edda:example.org': 'Edda Finch',
};

const start = (view) => view.page.getByTestId('start-page');
const welcome = (view) => start(view).getByRole('heading', { name: 'Welcome to Dirac' });
/** The rooms name those in them, as the backend's do. */
const introduce = (view) =>
  view.world('change', HARBOR, {
    heroes: Object.entries(NAMES).map(([userId, displayName]) => ({ userId, displayName })),
  });
/** The page's groups: each heading with its rows, "name | message | when | count". */
const groups = (view) =>
  start(view).evaluate((page) =>
    [...page.querySelectorAll('section')].map((section) => [
      section.querySelector('h2').parentElement.innerText.replace(/\s+/g, ' '),
      ...[...section.querySelectorAll('[data-room]')].map((row) =>
        [
          row.querySelector('[data-last-message]')?.previousElementSibling?.innerText ??
            row.querySelectorAll('span span')[1]?.innerText,
          row.querySelector('[data-last-message]')?.innerText ?? '-',
          row.querySelector('time')?.innerText ?? '-',
          row.querySelector('time')?.nextElementSibling?.innerText.trim() ?? '-',
        ].join(' | ')
      ),
    ])
  );
/** The rooms of each group, by what stands before the colon of their IDs. */
const order = (view) =>
  start(view).evaluate((page) =>
    [...page.querySelectorAll('section')].map((section) =>
      [...section.querySelectorAll('[data-room]')]
        .map(({ dataset }) => dataset.room.slice(1).split(':')[0])
        .join(' ')
    )
  );
const said = (view, roomId) =>
  start(view)
    .locator(`[data-room="${roomId}"]`)
    .evaluate((row) => row.querySelector('[data-last-message]')?.innerText);
const forgetAll = (view) =>
  Promise.all([...IDS, 'trail'].map((id) => view.world('forget', `!${id}:example.org`)));
const go = (view, path) =>
  view.page.evaluate((to) => {
    window.location.hash = to;
  }, path);

await mainViewSuite((check) => {
  check('unread rooms stand first, then those active last', {}, async (view) => {
    await introduce(view);
    await eventually(
      () => groups(view),
      [
        [
          'Unread 2',
          'Ledger | Ada Quill: Robin Vale, please sign | Yesterday | 4',
          'Garden Club | Bram Tenfold: Rain is due tonight | 08:30 AM | 2',
        ],
        [
          'Recent',
          'Harbor Plans | You: See you at the pier | 11:00 AM | -',
          'Ada Quill | Hello Robin | Yesterday | -',
          'Trail Notes | Bram Tenfold: Trail note 260 | Yesterday | -',
          'Looms | Edda Finch: The warp is set | Yesterday | -',
          'Kilns | Edda Finch: Firing on Friday | Yesterday | -',
          'Dov Ashby | The lamp works | 12 May 2031 | -',
        ],
      ]
    );
    // A screen reader is told what the numbers count.
    await start(view)
      .getByRole('button', { name: /^Garden Club .*[0-9]+ (unread message|mention)/ })
      .waitFor();
    // All of it is known already: nothing is fetched and no timeline opened.
    const calls = await view.page.evaluate(() =>
      window.mockBackend.calls().map((call) => JSON.stringify(call))
    );
    const fetched = calls.filter((call) =>
      /timeline\.|event\.|room\.(warm|getState)|"\/_matrix\/client\/v\d\/(rooms|sync)/.test(call)
    );
    assert.deepEqual(fetched, []);

    await start(view).locator(`[data-room="${GARDEN}"]`).click();
    await view.sees(view.message('Rain is due tonight'));
    await start(view).waitFor({ state: 'detached' });
  });

  check('no row moves while one looks', {}, async (view) => {
    await eventually(() => order(view), ['ledger garden', 'harbor ada trail looms kilns dov']);
    await view.world('push', '!kilns:example.org', { id: '$hot', sender: ADA, text: 'Hot now' });
    await view.world('unread', '!kilns:example.org', { messages: 1, mentions: 1 });
    await eventually(() => said(view, '!kilns:example.org'), 'Ada Quill: Hot now');
    await view.world('unread', GARDEN, {});
    await view.world('push', ATTIC, { id: '$key', sender: ADA, text: 'Where is the key?' });
    await view.world('unread', ATTIC, { messages: 1 });
    await eventually(
      () => order(view),
      ['ledger garden attic', 'harbor ada trail looms kilns dov'],
      'what did not show comes last among the unread'
    );
    assert.match((await groups(view))[0][0], /^Unread 2$/);

    // Coming back sorts anew.
    await go(view, `/home/${HARBOR}`);
    await view.sees(view.message('See you at the pier'));
    await go(view, '/home/');
    await eventually(
      () => order(view),
      ['kilns ledger attic', 'harbor garden ada trail looms dov']
    );
  });

  check('more than six unread are shown on a press', {}, async (view) => {
    const more = IDS.filter((id) => id !== 'garden' && id !== 'ledger');
    for (const id of more) await view.world('unread', `!${id}:example.org`, { messages: 1 });
    await go(view, `/home/${TRAIL}`);
    await view.sees(view.message('Trail note 260'));
    await go(view, '/home/');
    await eventually(() => order(view), ['ledger harbor garden ada looms kilns', 'trail']);
    await view.button('Show 3 more').click();
    await eventually(
      () => order(view),
      ['ledger harbor garden ada looms kilns dov attic notices', 'trail']
    );
    assert.equal(await view.button('Show 3 more').count(), 0);
    // A muted room is none of them.
    await view.world('unread', '!notices:example.org', { messages: 1, muted: true });
    await go(view, `/home/${TRAIL}`);
    await view.sees(view.message('Trail note 260'));
    await go(view, '/home/');
    await view.button('Show 2 more').waitFor();
  });

  check('a last message tells no more than it may', {}, async (view) => {
    await introduce(view);
    const latest = (body, fields = {}) =>
      view.world('change', HARBOR, {
        latest: {
          eventId: '$x',
          sender: CLEO,
          ts: 1,
          body,
          local: false,
          failed: false,
          ...fields,
        },
      });
    const text = (content) => ({
      t: 'message',
      eventType: 'm.room.message',
      content: { msgtype: 'm.text', ...content },
    });
    const says = (words, what) => eventually(() => said(view, HARBOR), words, what);
    const place = await order(view);

    await latest(
      text({
        body: 'The gift is a sled',
        format: 'org.matrix.custom.html',
        formatted_body: 'The gift is <span data-mx-spoiler>a sled</span>',
      })
    );
    await says('Cleo Marsh: The gift is Spoiler');
    assert.doesNotMatch(await start(view).innerHTML(), /sled/);
    await latest(text({ body: 'Send me money' }), { shield: 'unsigned' });
    await says('Cleo Marsh: New message', 'one the timeline warns about');
    await latest(text({ msgtype: 'm.image', body: 'pier.png' }));
    await says('Cleo Marsh: Sent an image');
    await latest(text({ body: 'It is due' }), { sender: ME, failed: true });
    await says('Not sent: It is due');
    await latest({ t: 'redacted' });
    await says(undefined, 'a deleted one');
    await latest({ t: 'utd', cause: 'unknown' });
    await says(undefined, 'one that cannot be read');
    await latest(text({ body: 'Hello' }));
    await says('Cleo Marsh: Hello');
    await view.world('setAccountData', 'm.ignored_user_list', { ignored_users: { [CLEO]: {} } });
    await says(undefined, 'from someone blocked');
    assert.deepEqual(await order(view), place, 'the row stayed where it was');
  });

  for (const theme of ['light', 'dark']) {
    check(
      `lines, headings and rows keep one measure (${theme})`,
      {
        at: `/home/${TRAIL}`,
        screen: { colorScheme: theme, viewport: { width: 1600, height: 900 } },
      },
      async (view) => {
        await view.sees(view.message('Trail note 260'));
        for (const id of IDS) await view.world('unread', `!${id}:example.org`, { messages: 1 });
        // The page orders the rooms by what the app knows when it opens.
        await view.link('Notices 1 unread message').waitFor();
        await go(view, '/home/');
        await view.button('Show 3 more').waitFor();
        const measures = await start(view).evaluate((page) => {
          const box = (one) => one.getBoundingClientRect();
          const [unread, lately] = page.querySelectorAll('section');
          const lines = [...unread.querySelectorAll('li')];
          const head = (section) => box(section.querySelector('h2').parentElement);
          const last = lines[lines.length - 1];
          return {
            headings: [unread, lately].map((one) => head(one).height),
            before: [unread, lately].map((one) => head(one).top - box(one).top),
            picture: lines.map((line) => {
              const picture = box(line.querySelector('button').firstElementChild);
              return [picture.top - box(line).top, box(line).bottom - picture.bottom];
            }),
            more:
              box(unread.querySelector(':scope > div:last-child button')).top - box(last).bottom,
            moreHigh: box(unread.querySelector(':scope > div:last-child button')).height,
            column: box(unread).width,
          };
        });
        const near = (is, wanted, what) => assert.ok(Math.abs(is - wanted) <= 1, `${what}: ${is}`);
        measures.headings.forEach((high) => near(high, 57, 'a heading with its line'));
        measures.before.forEach((high) => near(high, 12, 'before a group'));
        // The words are 43 high beside a picture of 40, and the line is one more.
        measures.picture.flat().forEach((gap) => near(gap, 13.5, 'around a picture'));
        near(measures.more, 12, 'above the button');
        near(measures.moreHigh, 32, 'the button');
        near(measures.column, 900, 'the column');
        assert.deepEqual(await unevenButtons(view.page), []);
      }
    );
  }

  check('a new account is offered the ways to begin', {}, async (view) => {
    const { page, over } = view;
    await start(view).locator('[data-room]').first().waitFor();
    await forgetAll(view);
    await welcome(view).waitFor();
    const ways = () =>
      start(view).evaluate((one) =>
        [...one.querySelectorAll('li button')].map((way) => way.innerText.trim())
      );
    const all = [
      'Direct message',
      'Explore Rooms',
      'Create a room',
      'Join with an address',
      'Set your name and picture',
      `Copy user link\n${ME}`,
    ];
    await eventually(ways, all);
    // The list beside it does not offer the same once more.
    await page.getByText('No rooms or direct chats here yet', { exact: true }).waitFor();
    assert.deepEqual(await view.listed(), [
      'Notifications',
      'Invites',
      'Message Search',
      'Explore Rooms',
    ]);

    await view.world('addRoom', {
      roomId: '!watch:example.org',
      name: 'Night Watch',
      membership: 'invited',
      inviter: { userId: ADA, displayName: 'Ada Quill' },
    });
    await eventually(ways, ['1 invitation', ...all]);
    await page.getByText('No rooms or direct chats here yet', { exact: true }).waitFor();

    assert.equal(await view.button('Create Room').count(), 0);

    const way = (name) => start(view).getByRole('button', { name });
    const back = async () => {
      await go(view, '/home/');
      await welcome(view).waitFor();
    };
    const leads = async (name, path) => {
      await way(name).click();
      await eventually(() => new URL(page.url()).hash, `#${path}`, name);
      // With an invitation the list itself offers nothing in their place.
      await page
        .getByText('No rooms or direct chats here yet', { exact: true })
        .waitFor({ state: 'detached' });
      await back();
    };
    await leads('1 invitation', '/home/invites/');
    await leads('Direct message', '/home/new-chat/');
    await leads('Explore Rooms', '/explore/example.org');
    await way('Create a room').click();
    await page.getByRole('dialog', { name: 'Create a room' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: 'Create a room' }).waitFor({ state: 'detached' });
    await way('Set your name and picture').click();
    const settings = page.getByTestId('settings');
    await settings.getByRole('heading', { level: 1, name: 'Account' }).waitFor();
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });
    await way('Copy user link').click();
    await way('Copied').waitFor();
    await view.copies(`https://matrix.to/#/${ME}`);
    await way('Join with an address').click();
    await over.getByPlaceholder('#community:server').waitFor();
    await page.keyboard.press('Escape');
    await over.getByPlaceholder('#community:server').waitFor({ state: 'detached' });

    // With the first room the page changes to the lists.
    await view.world('addRoom', { roomId: '!first:example.org', name: 'First Steps' });
    await eventually(() => order(view), ['first']);
    await welcome(view).waitFor({ state: 'detached' });
    await page
      .getByText('No rooms or direct chats here yet', { exact: true })
      .waitFor({ state: 'detached' });
  });

  check(
    'while the rooms still load the page stays empty',
    { at: `/home/${HARBOR}` },
    async (view) => {
      const { page } = view;
      await view.sees(view.message('See you at the pier'));
      await view.world('setRoomListLoaded', false);
      await forgetAll(view);
      // What was told before the rooms went has been heard too.
      await view.row('Harbor Plans').waitFor({ state: 'detached' });
      await go(view, '/home/');
      await start(view).waitFor();
      await page.waitForTimeout(400);
      assert.equal(await welcome(view).count(), 0, 'nobody is told that they are new');
      assert.deepEqual(await order(view), []);
      await view.world('setRoomListLoaded', true);
      await welcome(view).waitFor();
      // Read again it is not taken off the screen.
      await view.world('setRoomListLoaded', false);
      await page.waitForTimeout(200);
      assert.equal(await welcome(view).count(), 1);
    }
  );

  check(
    'after a first sign-in the rooms wait for what is unread in them',
    { at: `/home/${HARBOR}` },
    async (view) => {
      const { page } = view;
      const come = (id, recencyTs, unread) =>
        view.world('addRoom', { roomId: `!${id}:example.org`, name: id, recencyTs, unread });
      const uncounted = {
        messages: 0,
        notifications: 0,
        mentions: 0,
        muted: false,
        local: false,
        server: { notifications: 0, highlights: 0 },
        markedUnread: false,
        dot: false,
        activity: false,
        listed: 0,
        provisional: true,
      };
      await view.sees(view.message('See you at the pier'));
      await view.world('setRoomListLoaded', false);
      await forgetAll(view);
      await view.row('Harbor Plans').waitFor({ state: 'detached' });
      await go(view, '/home/');
      await start(view).waitFor();
      await come('north', 30, uncounted);
      await come('south', 20, uncounted);
      await view.world('setRoomListLoaded', true);
      await view.row('north').waitFor();
      await page.waitForTimeout(400);
      assert.deepEqual(await order(view), [], 'in no order yet');
      assert.equal(await welcome(view).count(), 0, 'nobody is told that they are new');
      await view.world('unread', '!north:example.org', {});
      await view.world('unread', '!south:example.org', { messages: 2 });
      await eventually(() => order(view), ['south', 'north']);
      // Counted again, as after an absence, they stay where they are.
      await view.world('unread', '!north:example.org', { messages: 1, provisional: true });
      await page.waitForTimeout(200);
      assert.deepEqual(await order(view), ['south', 'north']);

      // For one that is never counted the others do not wait forever.
      await view.world('forget', '!north:example.org');
      await view.world('forget', '!south:example.org');
      await welcome(view).waitFor();
      await go(view, '/home/new-chat/');
      await start(view).waitFor({ state: 'detached' });
      await go(view, '/home/');
      await welcome(view).waitFor();
      await come('west', 40, uncounted);
      await view.row('west').waitFor();
      await page.waitForTimeout(300);
      assert.equal(await welcome(view).count(), 1, 'the page is not empty meanwhile');
      await eventually(() => order(view), ['west']);
      assert.equal(await welcome(view).count(), 0);
    }
  );

  check('on a phone there is only the list', { phone: true }, async (view) => {
    await view.sees(view.row('Harbor Plans'));
    assert.equal(await start(view).count(), 0);
    await forgetAll(view);
    await view.sees(view.page.getByText('No rooms or direct chats here yet', { exact: true }));
    assert.equal(await welcome(view).count(), 0);
  });
});
