// What a message's row and the lines around the messages say and offer, in the
// whole app on the mock backend: the menu for every kind of row, right and
// setting, the times, what a file on its way shows, who is typing, who has read,
// the start of a room and the place of one that was replaced, and the box a
// message is edited in.

/* eslint-disable no-await-in-loop, no-restricted-syntax -- one step after the other */
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { settled } from './support/pressAsItComes.mjs';

const HARBOR = '!harbor:example.org';
const ATTIC = '!attic:example.org';
const GARDEN = '!garden:example.org';
const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const CLEO = '@cleo:example.org';
const DOV = '@dov:example.org';
const ME = '@robin:example.org';
const at = `/home/${HARBOR}`;

const TIDES = 'High tide is at noon';
const PIER = 'See you at the pier';
const PLANKS = 'Two berths need planks';

const rowOf = (view, id) => view.timeline.locator(`[data-item-id="${id}"]`);

/** What the open menu offers, without the reactions at its top. */
const offers = async (view) =>
  (await view.offered()).filter((name) => !name.startsWith('React with'));

/** Opens the menu of a row by a right click on some words in it, and reads it. */
const menuOf = async (view, words) => {
  await words.click({ button: 'right' });
  await view.over.getByRole('button').first().waitFor();
  const all = await offers(view);
  await view.page.keyboard.press('Escape');
  await view.over.getByRole('button').first().waitFor({ state: 'detached' });
  return all;
};

/** The bar of a row that is under the pointer, by its last button. */
const barOf = (row) => row.getByRole('button', { name: 'Message options', exact: true });

const edit = async (view, text = PIER) => {
  await view.act(text, 'Edit Message');
  const box = view.timeline.locator('[contenteditable="true"]');
  await box.waitFor();
  return box;
};

await mainViewSuite((check) => {
  // --- What is offered ------------------------------------------------------

  check(
    'who may delete and pin is told by the rights',
    { at, settings: { developerTools: true, hideActivity: true } },
    async (view) => {
      // A moderator: all of it. Without activity nobody is told who has read.
      assert.deepEqual(await menuOf(view, view.message(PLANKS)), [
        'Add Reaction',
        'Reply',
        'Reply in Thread',
        'View Source',
        'Copy Text',
        'Hide media',
        'Copy Link',
        'Pin Message',
        'Delete',
        'Report',
      ]);
      const plain = {
        users: { [ADA]: 100 },
        events: { 'm.room.pinned_events': 50 },
        state_default: 50,
        redact: 50,
      };
      await view.world('setPowers', HARBOR, plain);
      await eventually(
        () => menuOf(view, view.message(PLANKS)),
        [
          'Add Reaction',
          'Reply',
          'Reply in Thread',
          'View Source',
          'Copy Text',
          'Hide media',
          'Copy Link',
          'Report',
        ]
      );
      // One's own may still be deleted.
      assert.deepEqual(await menuOf(view, view.message(PIER)), [
        'Add Reaction',
        'Reply',
        'Reply in Thread',
        'Edit Message',
        'View Source',
        'Copy Text',
        'Copy Link',
        'Delete',
      ]);
      // Unless nobody but moderators may delete at all; nor react.
      await view.world('setPowers', HARBOR, {
        ...plain,
        events: { ...plain.events, 'm.room.redaction': 50, 'm.reaction': 50 },
      });
      await eventually(
        () => menuOf(view, view.message(PIER)),
        ['Reply', 'Reply in Thread', 'Edit Message', 'View Source', 'Copy Text', 'Copy Link']
      );
      await rowOf(view, '$tides').hover();
      await barOf(rowOf(view, '$tides')).waitFor();
      const bar = rowOf(view, '$tides').getByRole('button', { name: /Add reaction|React with/ });
      assert.equal(await bar.count(), 0);
    }
  );

  check('a message in a thread starts no other', { at }, async (view) => {
    await view.world('push', HARBOR, {
      id: '$there',
      sender: ADA,
      text: 'Said in a thread',
      threadRoot: '$tides',
    });
    // The room only says that there is one; it is read in the thread.
    await view.page.locator('[data-thread-id="$tides"]').getByRole('button').click();
    const said = view.message('Said in a thread');
    await said.waitFor();
    const all = await menuOf(view, said);
    assert.ok(all.includes('Reply') && !all.includes('Reply in Thread'), all.join());
  });

  check(
    'a line about the room and an unknown event have a menu of their own',
    { at, settings: { showHiddenEvents: true, developerTools: true } },
    async (view) => {
      await view.world(
        'push',
        HARBOR,
        {
          id: '$name',
          sender: ADA,
          body: {
            t: 'state',
            eventType: 'm.room.name',
            stateKey: '',
            content: { name: 'Harbor' },
            prevContent: {},
          },
        },
        {
          id: '$odd',
          sender: ADA,
          body: { t: 'other', eventType: 'org.example.odd_thing', content: {} },
        }
      );
      const receipts = ['Read Receipts', 'View Source', 'Copy Link'];
      assert.deepEqual(
        await menuOf(view, rowOf(view, '$name').getByText(' set the room name')),
        receipts
      );
      assert.deepEqual(await menuOf(view, rowOf(view, '$odd').getByText(' event')), [
        ...receipts,
        'Delete',
        'Report',
      ]);
      // Its one button shows under the pointer.
      await rowOf(view, '$odd').hover();
      await rowOf(view, '$odd').getByRole('button', { name: 'Event options' }).click();
      await view.button('Report').waitFor();
    }
  );

  check(
    'a deleted message can be taken off the pinned ones, not put there',
    { at },
    async (view) => {
      const gone = {
        reactions: [],
        body: { t: 'redacted' },
        canReply: false,
        editable: false,
      };
      // The words this device has shown keep the row there.
      await view.message(PLANKS).waitFor();
      await view.world('change', HARBOR, {}, { pinnedEventIds: ['$tides'] });
      await view.world('patch', HARBOR, '$tides', gone);
      await view.world('patch', HARBOR, '$planks', gone);
      const words = (id) => rowOf(view, id).getByText('This message has been deleted');
      await words('$planks').waitFor();
      assert.ok((await menuOf(view, words('$tides'))).includes('Unpin Message'));
      assert.ok(!(await menuOf(view, words('$planks'))).includes('Pin Message'));
    }
  );

  check('with Alt, a picture among others has the menu of the browser', { at }, async (view) => {
    const picture = (id) => ({
      id,
      sender: ADA,
      body: {
        t: 'message',
        eventType: 'm.room.message',
        content: { msgtype: 'm.image', body: `${id}.png`, info: { w: 80, h: 60 } },
      },
    });
    await view.world('push', HARBOR, picture('$dock'), picture('$quay'));
    const tiles = view.timeline.locator('[data-image-tile]');
    await eventually(() => tiles.count(), 2);
    await tiles.last().click({ button: 'right', modifiers: ['Alt'] });
    await view.page.waitForTimeout(150);
    assert.equal(await view.button('Report').count(), 0);
    await tiles.last().click({ button: 'right' });
    await view.button('Report').waitFor();
    // A mouse leaves the focus alone; keys get it back where they were.
    const options = tiles.last().getByRole('button', { name: 'Image options' });
    await view.page.keyboard.press('Escape');
    await view.button('Report').waitFor({ state: 'detached' });
    await options.focus();
    await view.page.keyboard.press('Enter');
    await view.button('Report').waitFor();
    await view.page.keyboard.press('Escape');
    await view.button('Report').waitFor({ state: 'detached' });
    await eventually(() => options.evaluate((one) => one === document.activeElement), true);
  });

  check(
    'the bar comes back under the mouse after a finger opened the menu',
    {
      at,
      chromium: 'touches through its developer protocol',
    },
    async (view) => {
      const { page } = view;
      const row = rowOf(view, '$tides');
      await row.hover();
      await barOf(row).waitFor();
      const touch = await page.context().newCDPSession(page);
      const box = await view.message(TIDES).boundingBox();
      const point = { x: box.x + 20, y: box.y + box.height / 2 };
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await view.button('Copy Text').waitFor();
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      // The finger's menu stands alone.
      assert.equal(await barOf(row).isVisible(), false);
      await page.keyboard.press('Escape');
      await view.button('Copy Text').waitFor({ state: 'detached' });
      await page.mouse.move(700, 5);
      await row.hover();
      await barOf(row).waitFor();
    }
  );

  check(
    'on a phone, each sheet says what it is',
    { at, phone: true, chromium: 'touches through its developer protocol' },
    async (view) => {
      const { page } = view;
      await view.sees(view.message(PIER));
      const touch = await page.context().newCDPSession(page);
      for (const [item, name] of [
        ['Read Receipts', 'Seen by'],
        ['Select Text', 'Select Text'],
        ['Delete', 'Delete Message'],
      ]) {
        const box = await view.message(PIER).boundingBox();
        const point = { x: box.x + 20, y: box.y + box.height / 2 };
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        const menu = page.getByRole('dialog', { name: 'Menu' });
        await menu.getByRole('button', { name: 'Copy Text' }).waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await menu.getByRole('button', { name: item, exact: true }).click();
        const sheet = page.getByRole('dialog', { name, exact: true });
        await sheet.waitFor();
        await sheet.getByRole('button', { name: 'Close' }).first().click();
        await sheet.waitFor({ state: 'detached' });
        await page.waitForTimeout(400);
      }
    }
  );

  // --- What a row says ------------------------------------------------------

  for (const [layout, settings, today, yesterday, older] of [
    ['modern', { hour24Clock: false }, '10:00 AM', 'Yesterday 09:00 AM', '11 May 2031 10:00 AM'],
    [
      'modern, 24 hours and a format of its own',
      { hour24Clock: true, dateFormatString: 'YYYY-MM-DD' },
      '10:00',
      'Yesterday 09:00',
      '2031-05-11 10:00',
    ],
    ['compact', { messageLayout: 1, hour24Clock: true }, '10:00', '09:00', '10:00'],
  ]) {
    check(`each message says when it was sent: ${layout}`, { at, settings }, async (view) => {
      const time = (id) => rowOf(view, id).locator('time').innerText();
      await view.message(TIDES).waitFor();
      assert.deepEqual(
        [await time('$tides'), await time('$planks'), await time('$survey')],
        [today, yesterday, older]
      );
    });
  }

  check('under the pointer a row says whose it is', { at }, async (view) => {
    const id = rowOf(view, '$tides').getByText(ADA, { exact: true });
    await view.message(TIDES).waitFor();
    assert.equal(await id.isVisible(), false);
    await rowOf(view, '$tides').hover();
    await id.waitFor();
    await rowOf(view, '$planks').hover();
    await id.waitFor({ state: 'hidden' });
    // And with the focus of the keyboard, not with that of a click.
    await view.message(TIDES).click();
    await view.page.mouse.move(1, 1);
    await id.waitFor({ state: 'hidden' });
    await rowOf(view, '$thanks').focus();
    for (let step = 0; step < 30 && !(await id.isVisible()); step += 1) {
      await view.page.keyboard.press('Tab');
    }
    assert.ok(await id.isVisible());
  });

  check('keys that came with an invitation name who shared them', { at }, async (view) => {
    await view.world('patch', HARBOR, '$tides', {
      keyForwarder: { userId: BRAM, displayName: 'Bram Tenfold' },
    });
    const note = rowOf(view, '$tides').getByRole('note', {
      name: /^Keys shared by Bram Tenfold\./,
    });
    await note.waitFor();
    assert.equal(await note.innerText(), 'Keys shared by Bram Tenfold');
    assert.match(await note.getAttribute('title'), /authenticity can't be verified/);
  });

  check('a file on its way says how far it is, and can be stopped', { at }, async (view) => {
    const progress = (current, total) => ({
      sendState: { t: 'pending', since: 0, progress: { current, total } },
    });
    await view.world('push', HARBOR, {
      id: 'going',
      eventId: null,
      sender: ME,
      body: {
        t: 'message',
        eventType: 'm.room.message',
        content: {
          msgtype: 'm.file',
          body: 'plan.txt',
          filename: 'plan.txt',
          url: 'mxc://send-queue.localhost/one',
          info: { size: 2000, mimetype: 'text/plain' },
        },
      },
      ...progress(0, 0),
    });
    const row = rowOf(view, 'going');
    await row.getByText('Waiting to upload', { exact: true }).waitFor();
    await view.world('patch', HARBOR, 'going', progress(819, 2000));
    await row.getByText('Uploading 40%', { exact: true }).waitFor();
    // It has a bar of its own, and one way to stop it.
    assert.equal(await row.getByText('Sending…').count(), 0);
    await view.world('patch', HARBOR, 'going', progress(2000, 2000));
    await row.getByText('Sending', { exact: true }).waitFor();
    await row.getByRole('button', { name: 'Cancel upload' }).click();
    await eventually(async () => (await view.asked('timeline.cancel')).at(-1)?.itemId, 'going');
  });

  check(
    'a message is called back though sending it again is not answered',
    { at },
    async (view) => {
      const { page } = view;
      await view.message(PIER).waitFor();
      await view.world('push', HARBOR, {
        id: 'fails',
        eventId: null,
        sender: ME,
        text: 'Fails',
        sendState: { t: 'failed', reason: { t: 'forbidden' }, error: '' },
      });
      await view.world('hold', 'timeline.retry');
      const act = (name) => rowOf(view, 'fails').getByRole('button', { name, exact: true });
      await act('Delete').waitFor();
      // Nobody answers to what has just come. From then on every press counts, however quick.
      await settled(page);
      await act('Retry').click();
      await act('Retry').click();
      await act('Delete').click();
      await eventually(async () => (await view.asked('timeline.cancel')).length, 1);
      await page.waitForTimeout(100);
      assert.equal((await view.asked('timeline.retry')).length, 1);
      await view.world('release', 'timeline.retry');
    }
  );

  check('formatted words are copied where there are no plain ones', { at }, async (view) => {
    await view.world('push', HARBOR, {
      id: '$bare',
      sender: ADA,
      body: {
        t: 'message',
        eventType: 'm.room.message',
        content: {
          msgtype: 'm.text',
          body: '',
          format: 'org.matrix.custom.html',
          formatted_body: '<p>Only formatted</p>',
        },
      },
    });
    await view.act('Only formatted', 'Copy Text');
    await view.copies('Only formatted');
  });

  check('what was refused twice is said once, and put away as one', { at }, async (view) => {
    await view.message(PIER).waitFor();
    const refused = (id) => ({
      id,
      what: 'reaction',
      roomId: HARBOR,
      eventId: '$tides',
      gaveUp: false,
      identityReplaced: false,
    });
    await view.world('setDropped', [refused(1), refused(2)]);
    const said = rowOf(view, '$tides').locator('[data-dropped-sends]');
    await said.waitFor();
    await view.page.waitForTimeout(100);
    assert.equal(await said.count(), 1);
    await said.getByRole('button', { name: 'Dismiss' }).click();
    await said.waitFor({ state: 'detached' });
  });

  check(
    'in narrow columns on a phone, what stops a message stands under its words',
    { at, phone: true, settings: { messageLayout: 1 } },
    async (view) => {
      const now = await view.page.evaluate(() => Date.now());
      await view.message(PIER).waitFor();
      await view.world('push', HARBOR, {
        id: 'waits',
        eventId: null,
        sender: ME,
        text: 'Waiting',
        // Long enough for two lines.
        sendState: {
          t: 'waiting',
          since: now - 60_000,
          reason: { t: 'noConnection' },
          until: now + 30_000,
        },
      });
      const row = rowOf(view, 'waits');
      const cancel = row.getByRole('button', { name: 'Cancel', exact: true });
      await cancel.waitFor();
      const left = (one) =>
        one.evaluate((element) => {
          const words = document.createRange();
          words.selectNodeContents(element);
          return Math.round(words.getBoundingClientRect().left);
        });
      assert.equal(await left(cancel), await left(row.getByText(/^Not sent yet/)));
    }
  );

  for (const phone of [false, true]) {
    check(
      `the ID beside a long name in a reply can be read: ${phone ? 'phone' : 'desktop'}`,
      { at, phone },
      async (view) => {
        await view.message(PIER).waitFor();
        await view.world('changeMember', HARBOR, ADA, {
          displayName: 'Alexandrina Wilhelmina von Hohenstaufen the Elder of Somewhere Far',
          nameAmbiguous: true,
        });
        await view.world('push', HARBOR, {
          id: '$answer',
          sender: BRAM,
          text: 'So it is',
          inReplyTo: {
            eventId: '$tides',
            event: {
              t: 'ready',
              event: {
                eventId: '$tides',
                sender: ADA,
                senderProfile: { userId: ADA },
                ts: 1,
                local: false,
                failed: false,
                body: {
                  t: 'message',
                  eventType: 'm.room.message',
                  content: { msgtype: 'm.text', body: 'High tide is at noon, some say' },
                },
              },
            },
          },
        });
        const line = rowOf(view, '$answer').locator('[data-copy="reply"]');
        await line.locator('[data-id-beside]').waitFor();
        const { who, name, id, letters, server, words } = await line.evaluate((element) => {
          const box = (/** @type {Element | null | undefined} */ one) => {
            const { left, right, width } = /** @type {Element} */ (one).getBoundingClientRect();
            return { left, right, width };
          };
          const beside = element.querySelector('[data-id-beside]');
          const text = element.lastElementChild;
          return {
            who: box(element.firstElementChild),
            name: box(element.querySelector('b')?.parentElement),
            id: box(beside),
            letters: box(beside?.children[0]),
            server: box(beside?.children[1]),
            words: box(text),
          };
        });
        assert.ok(letters.width >= 14, `${letters.width} px before the homeserver`);
        assert.ok(server.right <= words.left && id.right <= who.right + 0.5, 'over nothing');
        assert.ok(
          name.width <= who.width * 0.61 && name.width > 30,
          `${name.width} px of the name`
        );
      }
    );
  }

  check('formatted words keep their order and can be read', { at }, async (view) => {
    const formatted = (id, html) => ({
      id,
      sender: ADA,
      body: {
        t: 'message',
        eventType: 'm.room.message',
        content: {
          msgtype: 'm.text',
          body: 'x',
          format: 'org.matrix.custom.html',
          formatted_body: html,
        },
      },
    });
    const bold = (tag) => `Hello <${tag}>שלום</${tag}> - <${tag}>עולם</${tag}>!`;
    const nested = (tag) => `<p>low ${`<${tag}>`.repeat(40)}far${`</${tag}>`.repeat(40)}</p>`;
    await view.world(
      'push',
      HARBOR,
      formatted('$b', bold('b')),
      formatted('$strong', bold('strong')),
      formatted('$sup', nested('sup')),
      formatted('$sub', nested('sub')),
      formatted('$mixed', `<p>low ${'<sup><sub>'.repeat(20)}far${'</sub></sup>'.repeat(20)}</p>`)
    );
    await rowOf(view, '$mixed').waitFor();
    // Two words that run from the right, with a sign between them: as one sentence.
    const order = (id, tag) =>
      rowOf(view, id)
        .locator(`[data-message-text] ${tag}`)
        .evaluateAll(([first, second]) => {
          const left = (/** @type {Element} */ one) => one.getBoundingClientRect().left;
          return left(first) > left(second);
        });
    assert.equal(await order('$b', 'b'), true);
    assert.equal(await order('$strong', 'strong'), true);
    for (const id of ['$sup', '$sub', '$mixed']) {
      const { size, height } = await rowOf(view, id).evaluate((row) => {
        const letters = /** @type {Element} */ ([...row.querySelectorAll('sup, sub')].at(-1));
        return {
          size: parseFloat(getComputedStyle(letters).fontSize),
          height: row.getBoundingClientRect().height,
        };
      });
      assert.ok(size >= 9 && height < 75, `${id}: letters of ${size} px, ${height} px high`);
    }
    // Copied with the messages around it, a picture is not marked.
    const face = rowOf(view, '$tides').getByRole('button', { name: /^Profile of/ });
    assert.equal(
      await face.evaluate((one) => {
        const { userSelect, webkitUserSelect } = getComputedStyle(
          /** @type {Element} */ (one.parentElement)
        );
        return userSelect || webkitUserSelect;
      }),
      'none'
    );
  });

  check('a long homeserver leaves a reply some of the name', { at, phone: true }, async (view) => {
    const far = '@ada:chat.long-harbor.example';
    await view.message(PIER).waitFor();
    await view.world('push', HARBOR, {
      id: '$far',
      sender: BRAM,
      text: 'From far away',
      inReplyTo: {
        eventId: '$gone',
        event: {
          t: 'ready',
          event: {
            eventId: '$gone',
            sender: far,
            senderProfile: { userId: far, displayName: 'Alexandrina Wilhelmina' },
            ts: 1,
            local: false,
            failed: false,
            body: {
              t: 'message',
              eventType: 'm.room.message',
              content: { msgtype: 'm.text', body: 'High tide is at noon, some say' },
            },
          },
        },
      },
    });
    await view.world('changeMember', HARBOR, far, {
      displayName: 'Alexandrina Wilhelmina',
      nameAmbiguous: true,
    });
    const line = rowOf(view, '$far').locator('[data-copy="reply"]');
    await line.locator('[data-id-beside]').waitFor();
    for (const width of [390, 360, 320]) {
      await view.page.setViewportSize({ width, height: 800 });
      await eventually(
        () =>
          line.evaluate((element) => {
            const right = (/** @type {Element} */ one) => one.getBoundingClientRect().right;
            const who = /** @type {Element} */ (element.firstElementChild);
            const name = /** @type {Element} */ (element.querySelector('b')?.parentElement);
            const server = /** @type {Element} */ (
              element.querySelector('[data-id-beside]')?.lastElementChild
            );
            return {
              name: name.getBoundingClientRect().width >= 24,
              server: right(server) <= Math.min(right(who), right(element)) + 0.5,
            };
          }),
        { name: true, server: true },
        `at ${width}`
      );
    }
  });

  check('a reaction is drawn as sent, and leaves no place when it goes', { at }, async (view) => {
    const { page } = view;
    const wide = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 20;
      return canvas.toDataURL('image/png').split(',')[1];
    });
    Object.assign(view.pictures, { wide: Buffer.from(wide, 'base64') });
    const row = rowOf(view, '$tides');
    const height = () => row.evaluate((one) => one.getBoundingClientRect().height);
    await view.message(TIDES).waitFor();
    await view.world('patch', HARBOR, '$tides', { reactions: [] });
    await row.locator('[data-reaction-key]').first().waitFor({ state: 'detached' });
    const alone = await height();
    await view.world('patch', HARBOR, '$tides', {
      reactions: [
        {
          key: 'mxc://example.org/wide',
          shortcode: 'wide',
          senders: [{ userId: ADA, ts: 0, pending: false }],
        },
        { key: '🎉', senders: [{ userId: ADA, ts: 0, pending: false }] },
      ],
    });
    const picture = row.locator('[data-reaction-key] img').first();
    await picture.waitFor();
    assert.equal(await picture.evaluate((one) => getComputedStyle(one).objectFit), 'contain');
    // It answers to the press before it is let go.
    const button = row.locator('[data-reaction-key="🎉"]');
    const color = () => button.evaluate((one) => getComputedStyle(one).backgroundColor);
    await button.hover();
    const pointed = await color();
    await page.mouse.down();
    await eventually(async () => (await color()) !== pointed, true, 'the color while pressed');
    await page.mouse.up();
    await view.world('patch', HARBOR, '$tides', { reactions: [{ key: '👍', senders: [] }] });
    await button.waitFor({ state: 'detached' });
    assert.equal(await height(), alone);
  });

  check('who reacted is a hint for the mouse, and nothing for a finger', { at }, async (view) => {
    const { page } = view;
    await view.message(TIDES).waitFor();
    const button = rowOf(view, '$tides').locator('[data-reaction-key]').first();
    const hints = page.getByRole('tooltip');
    await view.pointAt(button);
    await hints.filter({ hasText: 'reacted with' }).waitFor();
    await button.evaluate((one) => {
      /** @type {any} */ (window).kept = one;
    });
    // A finger takes over: no empty box stays, and the button does.
    await page.evaluate(() =>
      window.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch' }))
    );
    await hints.waitFor({ state: 'detached' });
    assert.ok(await page.evaluate(() => /** @type {any} */ (window).kept.isConnected));
    // And the mouse again.
    await view.pointAt(button);
    await hints.filter({ hasText: 'reacted with' }).waitFor();
  });

  check('four who reacted are three names and one other', { at }, async (view) => {
    const reacted = (...who) => ({
      reactions: [{ key: '🎉', senders: who.map((userId) => ({ userId, ts: 0, pending: false })) }],
    });
    const tip = (count) => view.page.getByText(new RegExp(`${count} reacted with`)).first();
    const point = async () => {
      await view.pointAt(rowOf(view, '$tides').locator('[data-reaction-key="🎉"]'));
    };
    await view.world('patch', HARBOR, '$tides', reacted(ADA, BRAM, CLEO, DOV));
    await point();
    await tip('Ada Quill, Bram Tenfold, Cleo Marsh and 1 other').waitFor();
    await view.world('patch', HARBOR, '$tides', reacted(ADA, BRAM, CLEO, DOV, ME));
    await point();
    await tip('Ada Quill, Bram Tenfold, Cleo Marsh and 2 others').waitFor();
  });

  check('the reactions of a message are gone through with the arrows', { at }, async (view) => {
    const { page, over } = view;
    const by = (key, ...who) => ({
      key,
      senders: who.map((userId) => ({ userId, ts: 0, pending: false })),
    });
    await view.world('patch', HARBOR, '$tides', {
      reactions: [by('👍', BRAM, CLEO), by('🎉', ADA), by('later', DOV)],
    });
    await view.act(TIDES, 'View Reactions');
    const tab = (name) => over.getByRole('tab', { name, exact: true, selected: true });
    const panel = (name) => over.getByRole('tabpanel', { name, exact: true });
    await tab('👍 2').focus();
    const steps = [
      ['ArrowRight', '🎉 1', 'Ada Quill'],
      ['ArrowRight', '“later”, 1', 'Dov Ashby'],
      ['ArrowRight', '👍 2', 'Bram Tenfold'],
      ['ArrowLeft', '“later”, 1', 'Dov Ashby'],
      ['Home', '👍 2', 'Cleo Marsh'],
      ['End', '“later”, 1', 'Dov Ashby'],
    ];
    for (const [key, name, person] of steps) {
      await page.keyboard.press(key);
      await tab(name).waitFor();
      assert.ok(
        await tab(name).evaluate((one) => one === document.activeElement),
        `${key}: ${name}`
      );
      await panel(name).getByRole('button', { name: person }).waitFor();
    }
    // The row is one stop of Tab.
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    assert.ok(await tab('“later”, 1').evaluate((one) => one === document.activeElement));
  });

  check('who has read a message is looked up in sight', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world('withholdReaders');
    await view.act(PIER, 'Read Receipts');
    await view.over.getByText('Seen by', { exact: true }).waitFor();
    await view.over.getByRole('img', { name: 'Checking who has read this message…' }).waitFor();
  });

  check(
    'readers of an earlier message are not passed off as those of a new one',
    { at },
    async (view) => {
      const { over } = view;
      const missing = 'Could not find out who has read this message.';
      const earlier =
        'Couldn’t check who has read the latest message. This list is for an earlier message.';
      await view.message(PIER).waitFor();
      await view.world('patch', HARBOR, '$pier', { receipts: [{ userId: BRAM, ts: 0 }] });
      await view.button('Show users following the conversation').click();
      await over.getByText('Bram Tenfold').waitFor();
      await view.world('withholdReaders', true);
      await view.world('push', HARBOR, {
        id: '$newest',
        sender: DOV,
        text: 'Newest words',
        receipts: [{ userId: DOV, ts: 0 }],
      });
      await over.getByRole('status').filter({ hasText: earlier }).waitFor({ state: 'attached' });
      await over.getByText('Bram Tenfold').waitFor();
      await view.page.keyboard.press('Escape');
      // Without an earlier list there is only that it cannot be known.
      await view.act(TIDES, 'Read Receipts');
      await over.getByText(missing).waitFor();
      assert.equal(await over.getByText(earlier).count(), 0);
    }
  );

  // --- Below the messages ---------------------------------------------------

  check('several who type are named in the order they began', { at }, async (view) => {
    const line = view.page.getByTestId('room-view-typing');
    const says = (text) => eventually(() => line.innerText(), text);
    await view.message(PIER).waitFor();
    await view.world('type', HARBOR, [CLEO, ADA, BRAM]);
    await says('Cleo Marsh, Ada Quill and Bram Tenfold are typing...');
    await view.world('type', HARBOR, [CLEO, ADA, BRAM, DOV]);
    await says('Cleo Marsh, Ada Quill, Bram Tenfold and 1 other are typing...');
    // The messages stay where they are when it comes and goes.
    const place = await view.message(PIER).boundingBox();
    await view.world('type', HARBOR, [ADA, BRAM]);
    await says('Ada Quill and Bram Tenfold are typing...');
    await view.world('type', HARBOR, [ME]);
    await line.waitFor({ state: 'detached' });
    assert.deepEqual(await view.message(PIER).boundingBox(), place);
  });

  check('a line of who types that cannot be put away says so', { at }, async (view) => {
    const { page } = view;
    await view.message(PIER).waitFor();
    await view.world('type', HARBOR, [CLEO]);
    await view.world('refuse', 'room.dropTyping', 'Not now');
    await view.button('Dismiss typing indicator').click();
    await page.getByText('Couldn’t dismiss the typing indicator. Try again.').first().waitFor();
    assert.equal(await page.getByTestId('room-view-typing').count(), 1);
  });

  check(
    'without activity nobody types and nobody has read',
    { at, settings: { hideActivity: true } },
    async (view) => {
      await view.message(PIER).waitFor();
      const composer = await view.composer.boundingBox();
      await view.world('type', HARBOR, [CLEO]);
      await view.world('patch', HARBOR, '$pier', { receipts: [{ userId: BRAM, ts: 0 }] });
      await view.page.waitForTimeout(200);
      assert.equal(await view.page.getByTestId('room-view-typing').count(), 0);
      assert.equal(await view.button('Show users following the conversation').count(), 0);
      assert.deepEqual(await view.composer.boundingBox(), composer);
    }
  );

  check('who reads stays in place as others come and go', { at }, async (view) => {
    const line = view.button('Show users following the conversation');
    const read = (...who) =>
      view.world('patch', HARBOR, '$pier', {
        receipts: who.map((userId) => ({ userId, ts: 0 })),
      });
    const faces = () =>
      line
        .locator('[data-user-id]')
        .evaluateAll((all) => all.map((one) => one.getAttribute('data-user-id')));
    await view.message(PIER).waitFor();
    const composer = await view.composer.boundingBox();
    // The last to have read comes first.
    await read(BRAM, CLEO);
    await eventually(faces, [CLEO, BRAM]);
    await line.evaluate((element) => {
      /** @type {any} */ (window).kept = [...element.querySelectorAll('[data-user-id]')];
    });
    // Told in another order, nobody moves; who is new stands in front.
    await read(CLEO, ADA, BRAM);
    await eventually(faces, [ADA, CLEO, BRAM]);
    assert.ok(
      await view.page.evaluate(() =>
        /** @type {any} */ (window).kept.every((/** @type {Element} */ one) => one.isConnected)
      )
    );
    // Nor when the timeline starts again, and the message has another ID in it.
    await view.world('patch', HARBOR, '$pier', { id: 'again', eventId: '$pier' });
    await view.timeline.locator('[data-item-id="again"]').waitFor();
    await view.page.waitForTimeout(200);
    assert.deepEqual(await faces(), [ADA, CLEO, BRAM]);
    await view.world('patch', HARBOR, 'again', { id: '$pier' });
    await read(ADA, BRAM);
    await eventually(faces, [ADA, BRAM]);
    assert.deepEqual(await view.composer.boundingBox(), composer);

    // Sixteen fit; the list has them all, and stays while the room goes on.
    await view.world('crowd', HARBOR, 20);
    const guests = Array.from(
      { length: 20 },
      (_, index) => `@guest-${String(index + 1).padStart(4, '0')}:example.org`
    );
    await read(...guests);
    await eventually(async () => (await faces()).length, 16);
    await line.click();
    await view.over.getByText('Seen by', { exact: true }).waitFor();
    await view.over.getByText('Guest 0001').waitFor();
    await view.over.getByText('Guest 0020').waitFor({ state: 'attached' });
    await view.world('interrupt', HARBOR);
    await view.world('resume', HARBOR);
    await view.page.waitForTimeout(200);
    await view.over.getByText('Seen by', { exact: true }).waitFor();
    await view.page.keyboard.press('Escape');
    await view.over.getByText('Seen by', { exact: true }).waitFor({ state: 'detached' });
    await read();
    await line.waitFor({ state: 'detached' });
    assert.deepEqual(await view.composer.boundingBox(), composer);
  });

  // --- The start of a room, and one that was replaced -----------------------

  check('a room says who made it, and leads to the one before', { at }, async (view) => {
    const { page } = view;
    await page.getByRole('heading', { name: 'Harbor Plans' }).first().waitFor();
    await page.getByText('Repairs before the summer season').first().waitFor();
    await view.world('change', HARBOR, { topic: null }, { creators: [ADA], predecessor: ATTIC });
    await page.getByText('This is the start of the conversation.').waitFor();
    await page.getByText('Created by @Ada Quill').waitFor();
    // Joined already, it is a press away.
    await view.button('Open Old Room').click();
    await view.message('Boxes are upstairs').waitFor();
    await view.openRoom('Harbor Plans');

    // Else it is joined first, by the servers of who is here; and if that fails, it says so.
    await view.world('change', ATTIC, { membership: 'left' });
    await view.world('refuse', 'room.join', 'Nobody there answers');
    await view.button('Join Old Room').click();
    await page.getByText('Nobody there answers').waitFor();
    // Joined in another way meanwhile, there is no failure to tell of.
    await view.world('change', ATTIC, { membership: 'joined' });
    await view.button('Open Old Room').waitFor();
    assert.equal(await page.getByText('Nobody there answers').count(), 0);
    await view.world('change', ATTIC, { membership: 'left' });
    await view.world('allow', 'room.join');
    await view.button('Join Old Room').click();
    await view.button('Open Old Room').waitFor();
    const joined = { idOrAlias: ATTIC, via: ['example.org'] };
    await view.askedFor('room.join', joined, joined);
    assert.equal(await page.getByText('Nobody there answers').count(), 0);
  });

  check('what came of joining a new room is said in its old one alone', { at }, async (view) => {
    const place = view.page.getByTestId('room-tombstone');
    const join = place.getByRole('button', { name: 'Join New Room' });
    const refused = place.getByText('Nobody there answers');
    await view.message(PIER).waitFor();
    await view.world('change', GARDEN, { membership: 'left' });
    await view.world('change', HARBOR, { tombstoned: true, successor: GARDEN });
    await view.world('change', ATTIC, { tombstoned: true, successor: GARDEN });
    await view.world('refuse', 'room.join', 'Nobody there answers');
    await join.click();
    await refused.waitFor();
    await view.openRoom('Attic');
    await view.message('Boxes are upstairs').waitFor();
    await join.waitFor();
    assert.equal(await refused.count(), 0);
    // Nor does it wait for what another room asked for.
    await view.world('hold', 'room.join');
    await join.click();
    await eventually(() => join.getAttribute('aria-disabled'), 'true');
    await view.openRoom('Harbor Plans');
    await view.message(PIER).waitFor();
    assert.notEqual(await join.getAttribute('aria-disabled'), 'true');
  });

  check('a replaced room shows its last words, and joins the new one', { at }, async (view) => {
    const { page } = view;
    await view.message(PIER).waitFor();
    await view.world('change', GARDEN, { membership: 'left' });
    await view.world('setState', HARBOR, 'm.room.tombstone', '', {
      body: 'We have moved to the garden',
      replacement_room: GARDEN,
    });
    await view.world('change', HARBOR, { tombstoned: true, successor: GARDEN });
    const place = page.getByTestId('room-tombstone');
    await place.getByText('We have moved to the garden').waitFor();
    // Nothing can be answered here any more.
    assert.ok(!(await menuOf(view, view.message(PIER))).includes('Reply'));
    await view.world('refuse', 'room.join', 'The garden is closed');
    await place.getByRole('button', { name: 'Join New Room' }).click();
    await place.getByText('The garden is closed').waitFor();
    assert.equal(
      await place.getByRole('status').filter({ hasText: 'The garden is closed' }).count(),
      1
    );
    await view.world('allow', 'room.join');
    // With the keyboard: the button has the focus until the room can be opened, and joins once.
    await view.world('hold', 'room.join');
    const join = place.getByRole('button', { name: 'Join New Room' });
    await join.focus();
    await page.keyboard.press('Enter');
    await eventually(() => join.getAttribute('aria-disabled'), 'true');
    await page.keyboard.press('Enter');
    assert.ok(await join.evaluate((one) => one === document.activeElement));
    await view.world('release', 'room.join');
    const open = place.getByRole('button', { name: 'Open New Room' });
    await open.waitFor();
    assert.ok(await open.evaluate((one) => one === document.activeElement));
    await place.getByRole('button', { name: 'Open New Room' }).click();
    await eventually(() => view.title.innerText(), 'Garden Club');
    const joined = { idOrAlias: GARDEN, via: ['example.org'] };
    await view.askedFor('room.join', joined, joined);
  });

  // --- The box a message is edited in ---------------------------------------

  check('an edit has its buttons, emoji and formats', { at }, async (view) => {
    const { page } = view;
    const box = await edit(view);
    const row = rowOf(view, '$pier');
    // The message's own bar is away while it is edited.
    await row.hover();
    assert.equal(await barOf(row).count(), 0);
    await page.keyboard.type(' ');
    await row.getByRole('button', { name: 'Emoji', exact: true }).click();
    await view.over.getByRole('textbox', { name: 'Search' }).pressSequentially('rocket');
    await view.over.getByText('Search Results').waitFor();
    await view.over.getByRole('button', { name: 'rocket emoji', exact: true }).first().click();
    await eventually(async () => (await box.innerText()).includes('🚀'), true, 'the emoji');
    // One chosen emoji closes the board; Escape would now end the edit.
    await view.over.getByRole('textbox', { name: 'Search' }).waitFor({ state: 'detached' });
    const formats = row.getByRole('button', { name: 'Formatting' });
    assert.equal(await formats.getAttribute('aria-expanded'), 'false');
    await formats.click();
    await row.getByRole('button', { name: 'Bold' }).waitFor();
    assert.equal(await formats.getAttribute('aria-expanded'), 'true');
    await view.world('hold', 'timeline.edit');
    await row.getByRole('button', { name: 'Save' }).click();
    // While it is saved nothing can be pressed or written.
    await eventually(() => row.getByRole('button', { name: 'Save' }).isDisabled(), true);
    assert.ok(await row.getByRole('button', { name: 'Cancel' }).isDisabled());
    assert.equal(await view.timeline.locator('[contenteditable="true"]').count(), 0);
    await view.world('release', 'timeline.edit');
    await row.getByRole('button', { name: 'Save' }).waitFor({ state: 'detached' });
    const [sent] = await view.asked('timeline.edit');
    assert.match(sent.content.body, /^See you at the pier\s+🚀/);
  });

  check(
    'with Enter for a new line, an edit is saved with Ctrl',
    { at, settings: { enterForNewline: true, editorToolbar: true } },
    async (view) => {
      const { page } = view;
      const box = await edit(view);
      // The formats are there from the start, as set.
      await rowOf(view, '$pier').getByRole('button', { name: 'Bold' }).waitFor();
      await page.keyboard.press('Enter');
      await page.keyboard.type('at six');
      assert.deepEqual(await view.asked('timeline.edit'), []);
      const save = await page.evaluate(() =>
        /Mac|iPhone|iPad/.test(navigator.platform) ? 'Meta+Enter' : 'Control+Enter'
      );
      await page.keyboard.press(save);
      await box.waitFor({ state: 'detached' });
      const [sent] = await view.asked('timeline.edit');
      assert.equal(sent.content.body, `${PIER}\nat six`);
    }
  );
});
