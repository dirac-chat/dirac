// What stands around a room's messages in the whole app, on the mock backend:
// its header with the menu, search and Jump to Time, and below the messages who writes, who has read, and what a room
// that is closed or to be read only says.
import assert from 'node:assert/strict';
import { NOW, eventually, mainViewSuite } from './support/mainView.mjs';

const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const CLEO = '@cleo:example.org';
const HARBOR = '!harbor:example.org';
const LEDGER = '!ledger:example.org';
const TRAIL = '!trail:example.org';
const at = `/home/${HARBOR}`;
const PIER = 'See you at the pier';
const DAY = 24 * 60 * 60 * 1000;
const MIDNIGHT = NOW - (NOW % DAY);

await mainViewSuite((check) => {
  check('the header names the room and its topic', { at }, async (view) => {
    const { page, over } = view;
    await eventually(() => view.title.innerText(), 'Harbor Plans');
    await view.button('Repairs before the summer season').click();
    await over.getByText('Repairs before the summer season').waitFor();
    await page.keyboard.press('Escape');
    await over.getByText('Repairs before the summer season').waitFor({ state: 'detached' });
    await view.world('change', HARBOR, { name: 'Pier Plans', topic: 'Berths first' });
    await eventually(() => view.title.innerText(), 'Pier Plans');
    await view.button('Berths first').waitFor();
  });

  check('a long topic is read in full, its links open, and it stays', { at }, async (view) => {
    const { page, over } = view;
    const words = 'berths '.repeat(280);
    const topic = `See https://example.org/plans or write to <b>Ada</b>.\n${words}`;
    await view.world('change', HARBOR, { name: `Harbor ${'Plans '.repeat(60)}`, topic });
    const line = page.locator('header').getByRole('button', { name: /^See https/ });
    await line.waitFor();
    assert.ok((await line.boundingBox()).height < 24, 'one line in the header');
    await line.focus();
    await page.keyboard.press('Enter');
    const dialog = over.getByRole('dialog');
    const link = dialog.getByRole('link', { name: 'https://example.org/plans' });
    await link.waitFor();
    assert.deepEqual(
      [await link.getAttribute('href'), await link.getAttribute('target')],
      ['https://example.org/plans', '_blank']
    );
    assert.match(await link.getAttribute('rel'), /noreferrer/);
    await dialog.getByText('<b>Ada</b>', { exact: false }).waitFor();
    const box = await dialog.boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= 800, 'within the window');
    // It scrolls to its end.
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 5000);
    // Written anew meanwhile, it says so where it is.
    await view.world('change', HARBOR, { topic: 'Berths first' });
    await dialog.getByText('Berths first', { exact: true }).waitFor();
    await view.world('unread', HARBOR, { messages: 1 });
    await page.waitForTimeout(150);
    assert.equal(await dialog.count(), 1, 'still open');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    const text = () => page.evaluate(() => document.activeElement?.textContent);
    await eventually(text, 'Berths first', 'the focus');
  });

  check(
    'a topic taken away while it is read leaves the focus in the header',
    { at },
    async (view) => {
      const { page, over } = view;
      const line = view.button('Repairs before the summer season');
      for (const byKey of [true, false]) {
        await line.waitFor();
        if (byKey) {
          await line.focus();
          await page.keyboard.press('Enter');
        } else await line.click();
        await over.getByRole('dialog').waitFor();
        await view.world('change', HARBOR, { topic: undefined });
        await over.getByRole('dialog').waitFor({ state: 'detached' });
        const more = view.button('More options').first();
        await eventually(
          () => more.evaluate((one) => one === document.activeElement),
          true,
          'focus'
        );
        // Given again, it is a line in the header and no dialog.
        await view.world('change', HARBOR, { topic: 'Repairs before the summer season' });
        await line.waitFor();
        assert.equal(await over.getByRole('dialog').count(), 0);
      }
    }
  );

  for (const theme of ['light', 'dark']) {
    check(
      `the header has room for its buttons at every width (${theme})`,
      { at, screen: { colorScheme: theme, viewport: { width: 1920, height: 800 } } },
      async (view) => {
        const { page } = view;
        await view.message(PIER).waitFor();
        await view.world('change', HARBOR, {
          name: `Harbor ${'Plans '.repeat(30)}`,
          topic: 'Repairs '.repeat(60),
        });
        const bar = page.locator('header').filter({ has: view.title });
        const read = () =>
          bar.evaluate((header) => {
            const boxes = [...header.querySelectorAll('button, input')]
              .filter((one) => !one.closest('[data-testid="header-search-bar"] *'))
              .map((one) => ({
                name: one.getAttribute('aria-label') ?? one.innerText.slice(0, 7),
                box: one.getBoundingClientRect(),
              }))
              .filter(({ box }) => box.width > 0)
              .sort((a, b) => a.box.left - b.box.left);
            const over = boxes.filter(
              ({ box }, index) => index > 0 && box.left < boxes[index - 1].box.right - 1
            );
            return {
              names: boxes.map(({ name }) => name).filter((name) => name !== 'Repairs'),
              over: over.map(({ name }) => name),
              out: boxes
                .filter(({ box }) => box.left < 0 || box.right > window.innerWidth + 0.5)
                .map(({ name }) => name),
            };
          });
        const wide = ['Start Call', 'Pinned messages', 'Recent mentions', 'Members'];
        for (const width of [1920, 1440, 1280, 1124, 1000, 900, 800, 700, 600, 480, 390, 320]) {
          await page.setViewportSize({ width, height: 800 });
          await eventually(async () => (await read()).names[0] === 'Back', width <= 750);
          await page.waitForTimeout(120);
          const { names, over, out } = await read();
          assert.deepEqual({ over, out }, { over: [], out: [] }, `at ${width}`);
          assert.ok(names.includes('More options'), `a menu at ${width}`);
          assert.ok((await view.title.boundingBox()).width > 40, `a name at ${width}`);
          if (width >= 1000) {
            assert.deepEqual(
              wide.filter((name) => !names.includes(name)),
              [],
              `at ${width}`
            );
          }
          if (width <= 700) assert.deepEqual(names.slice(0, 1), ['Back'], `at ${width}`);
        }
        // What has no room is in the menu.
        await view.button('More options').first().click();
        for (const item of ['room-menu-members', 'room-menu-pinned', 'room-menu-mentions']) {
          await page.getByTestId(item).waitFor();
        }
      }
    );
  }

  check(
    'the members have a button while the name keeps its place beside it, else a row in the menu',
    { at, phone: true },
    async (view) => {
      const { page } = view;
      await view.message(PIER).waitFor();
      await view.world('change', HARBOR, { name: `Harbor ${'Plans '.repeat(30)}` });
      const bar = page.locator('header').filter({ has: view.title });
      const button = bar.getByRole('button', { name: 'Members', exact: true });
      const item = page.getByTestId('room-menu-members');
      const more = view.button('More options').first();
      const shown = [];
      for (const letters of [100, 130]) {
        await page.evaluate((percent) => {
          document.documentElement.style.fontSize = `${percent}%`;
        }, letters);
        for (const width of [320, 360, 390, 412]) {
          const where = `at ${width} px, letters ${letters} %`;
          await page.setViewportSize({ width, height: 780 });
          await page.waitForTimeout(150);
          const name = (await view.title.boundingBox()).width;
          const size = await more.boundingBox();
          const inHeader = (await button.count()) === 1;
          shown.push([letters, width, inHeader]);
          if (inHeader) {
            assert.ok(name >= 99, `${name} px of the name ${where}`);
            const own = await button.boundingBox();
            const search = await view.button('Search in this room').boundingBox();
            assert.deepEqual([own.width, own.height, own.y], [size.width, size.height, size.y]);
            assert.ok(search.x < own.x && own.x < size.x, `between the two ${where}`);
          } else {
            assert.ok(name - size.width < 100, `${name} px of the name have room for it ${where}`);
          }
          await more.tap();
          await page.getByTestId('room-menu-pinned').waitFor();
          assert.equal(await item.count(), inHeader ? 0 : 1, `once, ${where}`);
          await page.goBack();
          await page.getByTestId('room-menu-pinned').waitFor({ state: 'detached' });
        }
      }
      assert.deepEqual(
        shown.filter(([letters]) => letters === 100).map(([, , inHeader]) => inHeader),
        [false, true, true, true],
        'in the header but for the narrowest'
      );

      // Both open the same page, and Back leads to the room.
      const members = page.getByTestId('members-drawer');
      const opens = async (press) => {
        await press();
        await view.sees(members.getByText('5 Members'));
        await page.goBack();
        await members.waitFor({ state: 'detached' });
        await view.sees(view.message(PIER));
      };
      await page.evaluate(() => document.documentElement.style.removeProperty('font-size'));
      await page.setViewportSize({ width: 390, height: 780 });
      await opens(() => button.tap());
      assert.equal(await button.getAttribute('aria-pressed'), 'false');
      await page.setViewportSize({ width: 320, height: 780 });
      await button.waitFor({ state: 'detached' });
      await opens(async () => {
        await more.tap();
        await item.tap();
      });
    }
  );

  check(
    'a header beside the search results has the members once, too',
    { at: `${at}?search=1`, screen: { viewport: { width: 1130, height: 800 } } },
    async (view) => {
      const { page } = view;
      await view.message(PIER).waitFor();
      const button = view.button('Members');
      await view.button('Pinned messages').waitFor({ state: 'detached' });
      const inHeader = (await button.count()) === 1;
      await view.button('More options').first().click();
      await page.getByTestId('room-menu-pinned').waitFor();
      assert.equal(await page.getByTestId('room-menu-members').count(), inHeader ? 0 : 1);
      assert.ok(inHeader, 'as a button, where the name has room');
    }
  );

  check('an encrypted room is searched by its own index', { at, phone: true }, async (view) => {
    const { page } = view;
    await view.world('change', HARBOR, { encrypted: true });
    await view.message(PIER).waitFor();
    // Asked once, when an encrypted room opens.
    await view.button('Keep off').tap();
    await view.button('Search in this room').tap();
    await eventually(() => /mode=encrypted&rooms=/.test(page.url()), true, 'its own search');
  });

  check(
    'a chat of two names the other, and says why they cannot be called',
    { at: '/direct/!ada:example.org' },
    async (view) => {
      const { page } = view;
      await view.message('Hello Robin').waitFor();
      await eventually(() => view.title.innerText(), 'Ada Quill');
      // Without a picture, their icon; no topic, no empty line.
      const bar = page.locator('header').filter({ has: view.title });
      assert.equal(await bar.locator('img').count(), 0);
      // A call that cannot be made says why.
      const call = page.getByTestId('room-call');
      const says = async (why) => {
        await eventually(() => call.isDisabled(), true, why);
        await page.mouse.move(700, 400);
        await call.hover({ force: true });
        await page.getByText(why, { exact: true }).waitFor();
      };
      await says(
        'Your homeserver doesn’t support starting calls. You can still join calls others start.'
      );
      await view.world('setPowers', '!ada:example.org', {
        ban: 50,
        invite: 0,
        kick: 50,
        redact: 50,
        state_default: 50,
        events_default: 0,
        users_default: 0,
        events: { 'org.matrix.msc3401.call.member': 50 },
        users: { [ADA]: 100 },
      });
      await says("You don't have permission to call here");
    }
  );

  check('the buttons of the header are worked with keys', { at }, async (view) => {
    const { page, over } = view;
    const { keyboard } = page;
    await view.message(PIER).waitFor();
    const members = view.button('Members');
    assert.equal(await members.getAttribute('aria-pressed'), 'true');
    await members.focus();
    await keyboard.press('Enter');
    await eventually(() => members.getAttribute('aria-pressed'), 'false');
    await page.getByTestId('members-drawer').waitFor({ state: 'detached' });
    await keyboard.press('Enter');
    await page.getByTestId('members-drawer').waitFor();
    // The menu: the arrows go through it, Escape closes it alone.
    const more = view.button('More options').first();
    await more.focus();
    await keyboard.press('Enter');
    await over.getByRole('button', { name: 'Leave Room' }).waitFor();
    const at = () => page.evaluate(() => document.activeElement?.textContent);
    await keyboard.press('ArrowDown');
    const first = await at();
    assert.ok((await view.offered()).includes(first), `in the menu: ${first}`);
    await keyboard.press('ArrowDown');
    assert.notEqual(await at(), first);
    await keyboard.press('ArrowUp');
    assert.equal(await at(), first);
    await keyboard.press('Escape');
    await over.getByRole('button', { name: 'Leave Room' }).waitFor({ state: 'detached' });
    assert.deepEqual(await view.asked('room.markRead'), [], 'the room is not read for it');
    await eventually(() => more.evaluate((one) => one === document.activeElement), true);
  });

  check('the menu worked with the mouse takes nothing from who writes', { at }, async (view) => {
    const { page, over, composer } = view;
    await view.message(PIER).waitFor();
    const more = view.button('More options').first();
    const leave = over.getByRole('button', { name: 'Leave Room' });
    await composer.click();
    let written = '';
    for (const { word, leaves } of [
      { word: 'one', leaves: () => view.choose('Copy Link') },
      {
        word: 'two',
        leaves: async () => {
          // It is there to choose while there is something unread.
          await view.world('unread', HARBOR, { messages: 1 });
          await view.choose('Mark as Read');
        },
      },
      { word: 'three', leaves: () => page.mouse.click(700, 400) },
    ]) {
      await more.click();
      await leave.waitFor();
      await leaves();
      await leave.waitFor({ state: 'detached' });
      await page.mouse.move(700, 400);
      // Whatever would take the focus, or open a hint, has had the time to.
      await page.waitForTimeout(400);
      assert.equal(await page.getByText('More Options', { exact: true }).count(), 0, 'no hint');
      await page.keyboard.type(word);
      written += word;
      await eventually(() => composer.innerText(), written, 'what is typed is not lost');
    }
  });

  check('names and topics written from the right run their own way', { at }, async (view) => {
    const { page, over } = view;
    const members = page.getByTestId('members-drawer');
    /** Where a character of the text stands, from the left of the box it is in. */
    const place = (locator, character) =>
      locator.evaluate((box, sign) => {
        const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const index = (node.textContent ?? '').indexOf(sign);
          if (index >= 0) {
            const range = document.createRange();
            range.setStart(node, index);
            range.setEnd(node, index + 1);
            const { left, right } = range.getBoundingClientRect();
            const around = box.getBoundingClientRect();
            return { left: left - around.left, inside: right <= around.right + 1 && left >= 0 };
          }
        }
        return undefined;
      }, character);
    // It ends at the left, where its sign stands.
    const endsLeft = async (locator, what) => {
      await locator.waitFor();
      const [first, sign] = [await place(locator, 'ש'), await place(locator, '!')];
      assert.ok(sign.left < first.left, `${what}: "!" at ${sign.left}, "ש" at ${first.left}`);
      assert.ok(sign.left < 24, `${what} starts at the left, as any other: ${sign.left}`);
    };
    const HELLO = 'שלום לכולם!';
    await view.world('change', HARBOR, { name: HELLO, topic: 'שיפוצים!' });
    await view.world('changeMember', HARBOR, BRAM, { displayName: 'שרה!' });
    await eventually(() => view.title.innerText(), HELLO);
    await endsLeft(view.title, "the room's name");
    await endsLeft(view.button('שיפוצים!'), 'the topic');
    const sara = members.getByText('שרה!', { exact: true });
    await endsLeft(sara, 'a member');
    await sara.click();
    await endsLeft(over.getByRole('heading', { name: 'שרה!', exact: true }), 'a profile');
    await page.keyboard.press('Escape');
    // In the dialog each paragraph has its own direction.
    await view.world('change', HARBOR, { topic: 'See the plans.\nשיפוצים!' });
    await view.button('See the plans. שיפוצים!').click();
    const text = over.getByText('See the plans.');
    await text.waitFor();
    assert.ok((await place(text, 'S')).left < 1);
    assert.ok((await place(text, '!')).left < (await place(text, 'ש')).left, 'the second one');
    await page.keyboard.press('Escape');
    // Too long for its place, one sees how it begins.
    await view.world('change', HARBOR, { name: `שלום ${'רחוק '.repeat(80)}`, topic: 'Berths' });
    await eventually(async () => (await place(view.title, 'ש')).inside, true, 'its beginning');
    await view.world('changeMember', HARBOR, BRAM, { displayName: `שרה ${'רחוקה '.repeat(20)}` });
    await eventually(
      async () => (await place(members.getByText('רחוקה').first(), 'ש')).inside,
      true,
      "a member's beginning"
    );
  });

  check(
    "the room's menu marks it as read, links to it and leaves it",
    { at: `/home/${LEDGER}` },
    async (view) => {
      const { page, over } = view;
      await view.message('The audit is done').waitFor();
      const more = view.button('More options').first();
      const leave = over.getByRole('button', { name: 'Leave Room', exact: true });
      // It was read by being opened.
      await eventually(async () => (await view.asked('timeline.markRead')).length > 0, true);
      await more.click();
      await leave.waitFor();
      assert.deepEqual(await view.offered(), [
        'Mark as Read',
        'Notifications',
        'Load media manually',
        'Invite',
        'Copy Link',
        'Room Settings',
        'Jump to Time',
        'Leave Room',
      ]);
      const read = over.getByRole('button', { name: 'Mark as Read' });
      await eventually(() => read.isDisabled(), true, 'nothing left to read');
      await view.world('unread', LEDGER, { messages: 2 });
      await eventually(() => read.isDisabled(), false, 'something to read');
      await read.click();
      await leave.waitFor({ state: 'detached' });
      await view.askedFor('room.markRead', {
        roomId: LEDGER,
        private: false,
        mainOnly: false,
        keepMarkedUnread: false,
      });

      await more.focus();
      await page.keyboard.press('Enter');
      await view.choose('Copy Link');
      await view.copies(`https://matrix.to/#/${LEDGER}?via=example.org`);

      await more.click();
      await view.choose('Invite');
      const field = over.getByRole('combobox', { name: 'Invite to Ledger' });
      await field.fill('@fern:example.org');
      await field.press('Enter');
      await over.getByRole('button', { name: 'Invite', exact: true }).last().click();
      await view.askedFor('room.invite', { roomId: LEDGER, userId: '@fern:example.org' });
      await page.keyboard.press('Escape');
      await field.waitFor({ state: 'detached' });

      await more.click();
      await leave.click();
      await over.getByRole('heading', { name: 'Leave Ledger?' }).waitFor();
      await view.choose('Leave');
      await view.askedFor('room.leave', { roomId: LEDGER });
      await view.row('Ledger').waitFor({ state: 'detached' });
    }
  );

  check('a button says what a press does, and is lit while it is open', { at }, async (view) => {
    const { page } = view;
    await view.message(PIER).waitFor();
    const lit = async () => {
      const all = [];
      for (const name of [/^Pinned messages/, 'Recent mentions', 'Members']) {
        const button = page.locator('header').getByRole('button', { name, exact: true });
        if ((await button.getAttribute('aria-pressed')) === 'true') all.push(String(name));
      }
      return all;
    };
    const says = async (name, words) => {
      await view.pointAt(view.button(name));
      await page.getByText(words, { exact: true }).waitFor();
    };
    await says('Members', 'Hide Members');
    await says('Recent mentions', 'Show Recent Mentions');
    await says('More options', 'More Options');
    await says('Pinned messages', 'Show Pinned Messages');
    await view.button('Pinned messages').click();
    await eventually(lit, ['/^Pinned messages/'], 'one at a time');
    await says('Members', 'Show Members');
    await says('Pinned messages', 'Hide Pinned Messages');
    // In place of what is open, and not beside it.
    await view.button('Members').click();
    await eventually(lit, ['Members']);
    await page.getByTestId('members-drawer').waitFor();
    await says('Pinned messages', 'Show Pinned Messages');
  });

  check('the pinned messages are counted', { at }, async (view) => {
    const { page } = view;
    await view.message(PIER).waitFor();
    await view.world('change', HARBOR, {}, { pinnedEventIds: ['$survey', '$tides'] });
    await eventually(() => view.button('Pinned messages, 2').innerText(), '2');
    await page.setViewportSize({ width: 390, height: 780 });
    await view.button('More options').first().click();
    await eventually(
      async () => (await page.getByTestId('room-menu-pinned').innerText()).split('\n'),
      ['Pinned Messages', '2']
    );
  });

  check('a room without a name goes by its address, then by its ID', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world('change', HARBOR, { name: '', topic: undefined });
    await eventually(() => view.title.innerText(), '#harbor:example.org');
    // Without a topic there is no line for one.
    const bar = view.page.locator('header').filter({ has: view.title });
    assert.deepEqual((await bar.locator('h2').locator('xpath=..').innerText()).split('\n'), [
      '#harbor:example.org',
    ]);
    await view.world('change', HARBOR, { canonicalAlias: undefined });
    await eventually(() => view.title.innerText(), HARBOR);
  });

  check('a link goes by the address, else waits for the servers', { at }, async (view) => {
    const { page } = view;
    await view.message(PIER).waitFor();
    const more = view.button('More options').first();
    const copy = async () => {
      await more.click();
      await view.choose('Copy Link');
      await view.over.getByRole('button', { name: 'Copy Link' }).waitFor({ state: 'detached' });
    };
    await copy();
    await view.copies('https://matrix.to/#/#harbor:example.org');
    assert.deepEqual(await view.asked('room.via'), [], 'nobody needs them');

    // Still on their way, the link is copied when they are here.
    await view.world('hold', 'room.via');
    await view.openRoom('Attic');
    await view.message('Boxes are upstairs').waitFor();
    await copy();
    await page.waitForTimeout(150);
    assert.equal(
      await page.evaluate(() => window.copied),
      'https://matrix.to/#/#harbor:example.org',
      'not without them'
    );
    await view.world('release', 'room.via');
    await view.copies('https://matrix.to/#/!attic:example.org?via=example.org');

    await view.world('refuse', 'room.via');
    await view.openRoom('Trail Notes');
    await view.message('Trail note 260').waitFor();
    await copy();
    await page.getByText('Could not copy the link to the room.').waitFor();
  });

  check('another room closes the menu and what it opened', {}, async (view) => {
    const { page, over } = view;
    await view.openRoom('Harbor Plans');
    await view.message(PIER).waitFor();
    await view.openRoom('Attic');
    await view.message('Boxes are upstairs').waitFor();
    const more = view.button('More options').first();
    await more.click();
    await over.getByRole('button', { name: 'Leave Room' }).waitFor();
    await page.goBack();
    await view.message(PIER).waitFor();
    await over.getByRole('button', { name: 'Leave Room' }).waitFor({ state: 'detached' });
    await page.goForward();
    await view.message('Boxes are upstairs').waitFor();
    await more.click();
    await view.choose('Jump to Time');
    await over.getByText('Jump to Time').waitFor();
    await page.goBack();
    await view.message(PIER).waitFor();
    await over.getByText('Jump to Time').waitFor({ state: 'detached' });
  });

  check(
    'where the bar has no room, a button opens the search as a page',
    { at: '/!guild:example.org/!looms:example.org', phone: true },
    async (view) => {
      const { page } = view;
      await view.message('The warp is set').waitFor();
      assert.equal(await page.getByTestId('room-header-search').count(), 0);
      await view.button('Search in this room').tap();
      const address = () => decodeURIComponent(new URL(page.url()).hash);
      await eventually(
        address,
        '#/!guild:example.org/search?mode=unencrypted&rooms=!looms:example.org',
        'the search of its space, for this room'
      );
      await page.goBack();
      await view.sees(view.message('The warp is set'));
    }
  );

  check(
    'a search beside the room goes on as a page in a window grown too narrow',
    { at: `/home/${TRAIL}?search=1&mode=unencrypted&term=note+7&rooms=${TRAIL}&senders=${ADA}` },
    async (view) => {
      const { page } = view;
      await page.getByText('Results for "note 7"').waitFor();
      await page.setViewportSize({ width: 800, height: 800 });
      await page.getByText('Results for "note 7"').waitFor({ state: 'detached' });
      await view.sees(view.message('Trail note 260'));
      await view.button('Search in this room').click();
      await page.getByText('Results for "note 7"').waitFor();
      const [path, query] = new URL(page.url()).hash.split('?');
      const { mode, term, rooms, senders, search } = Object.fromEntries(new URLSearchParams(query));
      assert.deepEqual(
        { path, mode, term, rooms, senders, search },
        {
          path: '#/home/search/',
          mode: 'unencrypted',
          term: 'note 7',
          rooms: TRAIL,
          senders: ADA,
          search: undefined,
        }
      );
    }
  );

  check(
    'on a phone the menu leaves nothing for Back once it opened a dialog',
    { phone: true },
    async (view) => {
      const { page, over } = view;
      await view.link('Harbor Plans').tap();
      await view.sees(view.message(PIER));
      await view.button('More options').first().tap();
      await page.getByRole('button', { name: 'Invite', exact: true }).tap();
      const field = page.getByRole('combobox', { name: 'Invite to Harbor Plans' });
      await field.waitFor();
      assert.equal(await page.getByRole('button', { name: 'Leave Room' }).count(), 0);
      await page.goBack();
      await field.waitFor({ state: 'detached' });
      assert.equal(await over.getByRole('button', { name: 'Leave Room' }).count(), 0);
      await view.sees(view.message(PIER));
      // Its own arrow goes to the list, wherever one came from.
      await view.button('Back').first().tap();
      await view.sees(view.link('Harbor Plans'));
    }
  );

  check('messages from a time are jumped to', { at: `/home/${TRAIL}` }, async (view) => {
    const { over } = view;
    await view.message('Trail note 260').waitFor();
    const jump = async (preset) => {
      await view.button('More options').first().click();
      await view.choose('Jump to Time');
      await view.choose(preset);
    };
    const rows = { showHidden: false, hideMembership: false, hideProfile: true };
    const yesterday = { roomId: TRAIL, ts: MIDNIGHT - DAY, rows };
    await jump('Yesterday');
    await over.getByRole('button', { name: '12:00 AM' }).waitFor();
    await over.getByRole('button', { name: '13 May 2031' }).waitFor();
    await view.world('refuse', 'room.eventAt', 'Nothing was found');
    await view.choose('Open Timeline');
    await over.getByText('Nothing was found').waitFor();
    await view.world('allow', 'room.eventAt');
    await view.choose('Open Timeline');
    await over.getByText('Jump to Time').waitFor({ state: 'detached' });
    await view.sees(view.message('Trail note 249'), 'the first of yesterday');
    await view.askedFor('room.eventAt', yesterday, yesterday);

    await jump('Beginning');
    await view.choose('Open Timeline');
    await view.sees(view.message('Trail note 1'), 'the first of all');
    const first = MIDNIGHT - DAY + 12 * 60 * 60 * 1000 - 260 * 60 * 60 * 1000;
    await view.askedFor('room.eventAt', yesterday, yesterday, { roomId: TRAIL, ts: first, rows });
  });

  check('the room is searched, and a result opened', { at: `/home/${TRAIL}` }, async (view) => {
    const { page, over } = view;
    await view.message('Trail note 260').waitFor();
    await page.getByRole('textbox', { name: 'Search messages' }).click();
    await over.getByRole('button', { name: 'This room, #Trail Notes' }).waitFor();
    await page.keyboard.type('note 7');
    await page.keyboard.press('Enter');
    await page.getByText('Results for "note 7"').waitFor();
    await page.getByText('11 results').waitFor();
    const [search] = (await view.asked('raw.request')).filter(({ path }) =>
      path.endsWith('/search')
    );
    const { search_term: term, filter } = search.body.search_categories.room_events;
    assert.equal(term, 'note 7');
    assert.deepEqual(filter.rooms, [TRAIL]);

    // The newest comes first; the results stay beside the message opened.
    await view.button('Open').first().click();
    await view.sees(view.message('Trail note 79'));
    assert.equal(await page.getByText('11 results').count(), 1);
    await view.button('Close the search').click();
    await page.getByText('11 results').waitFor({ state: 'detached' });
    await page.getByText('4 Members').waitFor();
    await view.sees(view.message('Trail note 79'));
  });

  check(
    'the filters the search bar has no room for are counted',
    { at: `/home/${TRAIL}?search=1&mode=unencrypted&rooms=${TRAIL}&senders=${ADA}` },
    async (view) => {
      await view.message('Trail note 260').waitFor();
      await view.button('1 more filter').waitFor();
    }
  );

  check('who is writing shows below the messages', { at }, async (view) => {
    const { page } = view;
    await view.message(PIER).waitFor();
    const line = page.getByTestId('room-view-typing');
    await view.world('type', HARBOR, [CLEO]);
    await eventually(() => line.innerText(), 'Cleo Marsh is typing...');
    await view.world('type', HARBOR, [CLEO, ADA]);
    await eventually(() => line.innerText(), 'Cleo Marsh and Ada Quill are typing...');
    await page.getByRole('button', { name: 'Dismiss typing indicator' }).click();
    await view.askedFor('room.dropTyping', { roomId: HARBOR });
    await line.waitFor({ state: 'detached' });
  });

  check('who has read the newest message shows below it', { at }, async (view) => {
    const { page, over } = view;
    await view.message(PIER).waitFor();
    const readers = page.getByRole('button', { name: 'Show users following the conversation' });
    assert.equal(await readers.count(), 0);
    await view.world('patch', HARBOR, '$pier', {
      receipts: [
        { userId: BRAM, ts: 0 },
        { userId: CLEO, ts: 0 },
      ],
    });
    await readers.click();
    await over.getByText('Bram Tenfold').waitFor();
    await over.getByText('Cleo Marsh').waitFor();
  });

  check('typing anywhere writes in the message box', { at }, async (view) => {
    const { page } = view;
    await view.message(PIER).click();
    await page.keyboard.type('Boat first');
    await eventually(() => view.composer.innerText(), 'Boat first');
    await page.keyboard.press('Enter');
    await view.sees(view.message('Boat first'));
  });

  check('a closed room leads to the one after it', {}, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await view.message('Boxes are upstairs').waitFor();
    await view.world('change', '!attic:example.org', {
      tombstoned: true,
      successor: '!garden:example.org',
    });
    await page.getByText('This room has been replaced and is no longer active.').waitFor();
    assert.equal(await view.composer.count(), 0);
    await view.button('Open New Room').click();
    await eventually(() => view.title.innerText(), 'Garden Club');
  });

  check('a room to read only says so', { at: '/home/!notices:example.org' }, async (view) => {
    const { page, over } = view;
    await view.message('Gates close at six').waitFor();
    await page.getByText('You do not have permission to post in this room').waitFor();
    assert.equal(await view.composer.count(), 0);
    await view.button('More options').first().click();
    await over.getByRole('button', { name: 'Invite', exact: true }).waitFor();
    assert.ok(await over.getByRole('button', { name: 'Invite', exact: true }).isDisabled());
    // The room's beginning invites nobody either.
    assert.ok(await view.button('Invite Member').isDisabled());
  });

  check('the beginning of a room invites', { at: `/home/${HARBOR}` }, async (view) => {
    await view.button('Invite Member').click();
    await view.over.getByRole('combobox', { name: 'Invite to Harbor Plans' }).waitFor();
  });
});
