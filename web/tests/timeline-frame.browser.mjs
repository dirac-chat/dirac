// What the timeline does as a whole, in the whole app, on the mock backend: what
// a press on a name, a picture, a quote or a pinned message leads to, settings
// changed while it is open, the place it keeps over an update, and the frame
// its messages stand in.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite, NOW } from './support/mainView.mjs';
import {
  mediaServer,
  message,
  picture,
  pictureContent,
  rowOf,
  say,
} from './support/mediaFiles.mjs';

const HARBOR = '!harbor:example.org';
const TRAIL = '!trail:example.org';
const LONG = '!long:example.org';
const ATTIC = '!attic:example.org';
const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const ROBIN = '@robin:example.org';
const at = `/home/${HARBOR}`;
const PIER = 'See you at the pier';
const TIDES = 'High tide is at noon';
const DELETED = 'This message has been deleted';
const HOUR = 3_600_000;
const PHONE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  userAgent:
    'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
};

/** What is written in the box, without what an empty one says. */
const written = (view) =>
  view.composer.evaluate((box) => {
    const copy = /** @type {HTMLElement} */ (box.cloneNode(true));
    copy.querySelectorAll('[data-slate-placeholder]').forEach((one) => one.remove());
    return (copy.textContent ?? '').replace(/[\uFEFF\u200B]/g, '').replace(/\u00A0/g, ' ');
  });
/** Changes settings as another window of the app does. */
const set = (view, changes) =>
  view.page.evaluate((next) => {
    const newValue = JSON.stringify({
      ...JSON.parse(localStorage.getItem('settings') ?? '{}'),
      ...next,
    });
    localStorage.setItem('settings', newValue);
    window.dispatchEvent(new StorageEvent('storage', { key: 'settings', newValue }));
  }, changes);
const address = (view) => view.page.evaluate(() => decodeURIComponent(window.location.hash));
/** A message that quotes another. */
const answer = (id, text, [quotedId, quoted], fields = {}) => ({
  id,
  sender: BRAM,
  text,
  inReplyTo: {
    eventId: quotedId,
    event: {
      t: 'ready',
      event: {
        eventId: quotedId,
        sender: ADA,
        senderProfile: { userId: ADA, displayName: 'Ada Quill' },
        ts: NOW - HOUR,
        local: false,
        failed: false,
        body: {
          t: 'message',
          eventType: 'm.room.message',
          content: { msgtype: 'm.text', body: quoted },
        },
      },
    },
  },
  ...fields,
});
/** Marks the rows on the page, and says how many of them are still there. */
const markRows = (view) =>
  view.timeline.evaluateHandle((timeline) =>
    Array.from(timeline.querySelectorAll('[data-message-id]'))
  );
const stillThere = (rows) =>
  rows.evaluate((all) => [all.length, all.filter((row) => row.isConnected).length]);

/**
 * Counts the rows that are drawn, in `window.rowsDrawn`. React tells its tools
 * of each change of the page, and marks what it drew for it.
 */
const countRows = ({ page }) =>
  page.addInitScript(() => {
    const DRAWN = 1;
    const page = /** @type {any} */ (window);
    page.rowsDrawn = 0;
    const count = (fiber) => {
      const before = fiber.alternate;
      const { item, ctx } = fiber.memoizedProps ?? {};
      if (item && ctx && typeof fiber.type !== 'string' && fiber.flags & DRAWN) page.rowsDrawn += 1;
      // The same children as before: nothing below was looked at.
      if (before && before.child === fiber.child) return;
      for (let child = fiber.child; child; child = child.sibling) count(child);
    };
    page.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      renderers: new Map(),
      supportsFiber: true,
      inject: () => 1,
      onScheduleFiberRoot: () => {},
      onCommitFiberRoot: (_, root) => count(root.current),
      onCommitFiberUnmount: () => {},
    };
  });
const rowsDrawn = (view) => view.page.evaluate(() => /** @type {any} */ (window).rowsDrawn);
const goTo = (view, to) =>
  view.page.evaluate((hash) => {
    window.location.hash = hash;
  }, to);

await mainViewSuite((check) => {
  check('a name goes where one writes, and one writes on behind it', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.composer.click();
    await view.ready();
    await view.page.keyboard.type('Ask about it');
    for (let step = 0; step < 'about it'.length; step += 1)
      await view.page.keyboard.press('ArrowLeft');
    const ada = view.timeline.getByRole('button', { name: 'Ada Quill', exact: true }).last();
    await ada.click();
    await view.composer.getByText('@Ada Quill').waitFor();
    await view.ready();
    await view.page.keyboard.type(' now ');
    await eventually(() => written(view), 'Ask @Ada Quill now about it');
  });

  check('a name that begins with an @ gets no second one', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world('changeMember', HARBOR, ADA, { displayName: '@quill' });
    await view.timeline.getByRole('button', { name: '@quill', exact: true }).last().click();
    await eventually(async () => (await written(view)).trim(), '@quill');
  });

  check("a picture shows its sender's card beside it", { at }, async (view) => {
    await view.message(PIER).waitFor();
    const face = rowOf(view, 'survey').locator(`button[data-user-id="${ADA}"]`).first();
    const from = await face.boundingBox();
    await face.click();
    const card = view.over.getByText(ADA, { exact: true });
    await card.waitFor();
    const to = await view.atRest(card);
    assert.ok(to.x >= from.x + from.width, `the card begins ${to.x - from.x} px from the picture`);
    assert.ok(to.x < from.x + 500, 'and is beside it');
    assert.equal(await written(view), '', 'nobody is mentioned');
  });

  check('a reply goes to the box of what is shown', { at }, async (view) => {
    await view.world('push', HARBOR, {
      id: '$oak',
      sender: ADA,
      text: 'Oak or pine?',
      threadRoot: '$order',
    });
    const answers = view.button('Cancel reply');
    await view.message(PIER).waitFor();
    await view.press(TIDES, 'Reply');
    await answers.waitFor();
    await view.ready();
    await view.page.evaluate((to) => {
      window.location.hash = to;
    }, `/home/${HARBOR}?thread=$order`);
    await view.message('Oak or pine?').waitFor();
    await answers.waitFor({ state: 'detached' });
    await view.press('Oak or pine?', 'Reply');
    await answers.waitFor();
    await answers.click();
    await view.page.evaluate((to) => {
      window.location.hash = to;
    }, `/home/${HARBOR}`);
    await view.message(PIER).waitFor();
    await answers.waitFor();
  });

  check(
    'on a phone no reply is offered while a message is edited',
    { at, phone: true },
    async (view) => {
      const { page } = view;
      await view.message(PIER).waitFor();
      const sheet = view.page.getByRole('dialog');
      const offers = async (name) => {
        await view.message(TIDES).dispatchEvent('contextmenu');
        await sheet.getByRole('button', { name: 'Copy Text', exact: true }).waitFor();
        const count = await sheet.getByRole('button', { name, exact: true }).count();
        await view.page.keyboard.press('Escape');
        await sheet.waitFor({ state: 'detached' });
        return count;
      };
      assert.equal(await offers('Reply'), 1);
      await view.message(PIER).dispatchEvent('contextmenu');
      await sheet.getByRole('button', { name: 'Edit Message', exact: true }).click();
      await view.page.getByText('Editing Message').waitFor();
      await sheet.waitFor({ state: 'detached' });
      assert.equal(await offers('Reply'), 0);
    }
  );

  check('a quote of what its thread does not hold leads to the room', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world(
      'push',
      HARBOR,
      answer('$oak', 'As the survey says', ['$survey', 'The dock survey is back'], {
        threadRoot: '$order',
      })
    );
    await view.page.evaluate((to) => {
      window.location.hash = to;
    }, `/home/${HARBOR}?thread=$order`);
    await view.message('As the survey says').waitFor();
    await view.seesNot(view.message('Two berths need planks'));
    await rowOf(view, 'oak').getByText('The dock survey is back').click();
    await view.sees(view.message('Two berths need planks'), 'the room');
    await view.sees(view.message('The dock survey is back'), 'the quoted message');
    assert.match(await address(view), /\$survey/);
    assert.doesNotMatch(await address(view), /thread=/);
  });

  const inThread = (count, sender = ADA, loaded = 100) => [
    ['addRoom', { roomId: LONG, name: 'Long Thread' }],
    [
      'history',
      LONG,
      Array.from({ length: count }, (_, index) => {
        const fields = {
          id: `$box-${index + 1}`,
          sender,
          text: `Box ${index + 1}`,
          ts: NOW - (count + 1 - index) * 60_000,
          ...(index > 0 && { threadRoot: '$box-1' }),
        };
        return index === count - 1
          ? { ...answer(fields.id, fields.text, ['$box-31', 'Box 31']), ...fields }
          : fields;
      }),
    ],
    ['loadThreadsBy', loaded],
  ];
  check(
    'a quote of an older message of the thread is looked for in the thread',
    { at, world: inThread(400) },
    async (view) => {
      await view.message(PIER).waitFor();
      await view.page.evaluate((to) => {
        window.location.hash = to;
      }, `/home/${LONG}?thread=$box-1`);
      await view.sees(view.message('Box 400'));
      assert.equal(await view.message('Box 31').count(), 1, 'the quote alone');
      await rowOf(view, 'box-400').getByText('Box 31', { exact: true }).click();
      await view.sees(rowOf(view, 'box-31'), 'the message itself');
      assert.match(await address(view), /thread=\$box-1/);
      const box = await view.atRest(rowOf(view, 'box-31'));
      const frame = await view.timeline.boundingBox();
      const off = box.y + box.height / 2 - (frame.y + frame.height / 2);
      assert.ok(Math.abs(off) < 40, `${off} px from the middle`);
    }
  );

  check(
    'an edit gone on with while a thread looks for a message it does not hold is shown',
    { at, world: inThread(400, ROBIN, 60) },
    async (view) => {
      const { page } = view;
      await view.message(PIER).waitFor();
      await goTo(view, `/home/${LONG}/$box-300?thread=$box-1`);
      await view.sees(rowOf(view, 'box-300'));
      await view.act('Box 300', 'Edit Message');
      const editor = page.locator('[data-slate-editor]:not([data-editable-name])');
      await editor.waitFor();
      await page.keyboard.type(' and more');
      await editor.getByText('Box 300 and more').waitFor();
      await goTo(view, at);
      await view.message(PIER).waitFor();
      await page.reload();
      await view.message(PIER).waitFor();
      await view.world('hold', 'timeline.paginate');
      await goTo(view, `/home/${LONG}/$box-lost?thread=$box-1`);
      await view.button('Resume editing').click();
      assert.equal(await view.timeline.locator('[data-message-id]').count(), 0, 'still looked for');
      await view.world('release', 'timeline.paginate');
      await editor.getByText('Box 300 and more').waitFor();
      await view.sees(editor, 'the edit');
      assert.equal(await page.locator('[data-timeline-loading]').count(), 0);
      assert.match(await address(view), /thread=/);
    }
  );

  check(
    'a pinned message named by a line is a press away',
    { at: `/home/${TRAIL}` },
    async (view) => {
      await view.sees(view.message('Trail note 260'));
      await view.world('push', TRAIL, {
        id: '$pins',
        sender: ADA,
        body: {
          t: 'state',
          eventType: 'm.room.pinned_events',
          stateKey: '',
          content: { pinned: ['$note-205'] },
          prevContent: {},
        },
      });
      const line = view.timeline.locator('[data-message-id="$pins"]');
      await line.getByText('Trail note 205').click();
      await view.sees(view.timeline.locator('[data-message-id="$note-205"]'), 'the message');
    }
  );

  check('what deleted messages said is shown and hidden for all at once', { at }, async (view) => {
    const ofTides = rowOf(view, 'tides');
    const ofSurvey = rowOf(view, 'survey');
    await view.message(PIER).waitFor();
    for (const id of ['$tides', '$survey']) {
      await view.world('patch', HARBOR, id, { body: { t: 'redacted' } });
    }
    const shows = async () => [
      await ofTides.getByText(TIDES, { exact: true }).count(),
      await ofSurvey.getByText('The dock survey is back', { exact: true }).count(),
    ];
    await eventually(() => view.timeline.getByText(DELETED).count(), 2);
    assert.deepEqual(await shows(), [0, 0]);
    await set(view, { showRedactedContent: true });
    await eventually(shows, [1, 1], 'shown');
    // One turned around, and the setting turned back: none is an exception any more.
    await ofTides.getByText(DELETED).click({ button: 'right' });
    await view.choose('Hide earlier content');
    await eventually(shows, [0, 1], 'but for one');
    await set(view, { showRedactedContent: false });
    await eventually(shows, [0, 0], 'hidden');
  });

  check('settings take hold while the room is open', { at }, async (view) => {
    await view.message(PIER).waitFor();
    const rows = await markRows(view);
    const whole = await stillThere(rows);
    assert.equal(whole[0], whole[1]);
    const time = rowOf(view, 'tides').locator('time').first();
    await eventually(() => time.innerText(), '10:00 AM');
    await set(view, { hour24Clock: true });
    await eventually(() => time.innerText(), '10:00');
    const long = rowOf(view, 'survey').locator('time').first();
    await set(view, { dateFormatString: 'YYYY/MM/DD' });
    await eventually(async () => /^2031\/05\/11/.test(await long.innerText()), true, 'the day');
    const before = (await rowOf(view, 'tides').boundingBox()).y;
    await set(view, { messageSpacing: '0' });
    await eventually(async () => (await rowOf(view, 'tides').boundingBox()).y !== before, true);
    await view.sees(view.message(PIER), 'the newest message is in sight still');
    assert.deepEqual(await stillThere(rows), whole, 'no row was made anew');
  });

  check('pictures go into a row and apart as the setting says', { at }, async (view) => {
    const server = await mediaServer(view.page);
    await view.message(TIDES).waitFor();
    const names = ['one', 'two', 'three'];
    names.forEach((name) => server.has(name, picture(400, 300)));
    await say(
      view,
      ...names.map((name) => message(name, pictureContent(name, { w: 400, h: 300 })))
    );
    const groups = () => view.timeline.getByTestId('image-group').count();
    await eventually(groups, 1);
    await set(view, { compactImageAttachmentMessages: false });
    await eventually(groups, 0);
    await eventually(() => view.timeline.locator('img[title]').count(), 3);
    await view.sees(rowOf(view, 'three'), 'the last of them');
    await set(view, { compactImageAttachmentMessages: true });
    await eventually(groups, 1);
  });

  for (const [given, asked] of [
    [true, 'one 300x400'],
    [false, 'one'],
  ]) {
    check(
      `a picture comes ${given ? 'as a small copy' : 'whole'} as the setting says`,
      { at, settings: { timelineImageThumbnails: given } },
      async (view) => {
        const server = await mediaServer(view.page);
        await view.message(TIDES).waitFor();
        server.has('one', picture(1600, 1200));
        await say(view, message('one', pictureContent('one', { w: 1600, h: 1200 })));
        await rowOf(view, 'one').locator('img[title]').waitFor();
        await eventually(() => server.asked, [asked]);
      }
    );
  }

  check('small copies keep their size while the page is zoomed', { at }, async (view) => {
    const server = await mediaServer(view.page);
    await view.message(TIDES).waitFor();
    server.has('one', picture(1600, 1200));
    await say(view, message('one', pictureContent('one', { w: 1600, h: 1200 })));
    const shown = rowOf(view, 'one').locator('img[title]');
    await shown.waitFor();
    await view.page.evaluate(() => {
      Object.defineProperty(window, 'devicePixelRatio', { value: 1.5, configurable: true });
      window.dispatchEvent(new Event('resize'));
    });
    await view.world('push', HARBOR, { id: '$later', sender: BRAM, text: 'Is it sharp?' });
    await view.sees(view.message('Is it sharp?'));
    await view.page.waitForTimeout(500);
    assert.deepEqual(server.asked, ['one 300x400']);
    // Chosen again, they are made for the screen as it is now.
    await set(view, { timelineImageThumbnails: false });
    await eventually(() => server.asked, ['one 300x400', 'one']);
    await set(view, { timelineImageThumbnails: true });
    await eventually(() => server.asked, ['one 300x400', 'one', 'one 450x600']);
  });

  for (const [where, back] of [
    ['further up', true],
    ['at the newest message', false],
  ]) {
    check(`an update leaves the room ${where}`, { at: '/home/' }, async (view) => {
      const { page } = view;
      await view.openRoom('Trail Notes');
      await view.sees(view.message('Trail note 260'));
      if (back) {
        await view.wheel(-900);
        await view.seesNot(view.message('Trail note 260'));
      }
      const before = await view.settled('Trail note');
      await page.evaluate(() => {
        /** @type {any} */ (window).beforeUpdate = true;
        window.takeUpdate();
      });
      await page.waitForFunction(
        () => !(/** @type {any} */ (window).beforeUpdate) && !!window.world
      );
      await view.sees(view.message(before.at(-1).text));
      const after = await view.settled('Trail note');
      const [first] = before;
      const same = after.find(({ text }) => text === first.text);
      assert.ok(same && Math.abs(same.top - first.top) <= 1, `${first.text} is where it was`);
      assert.equal(await view.button('Jump to Latest').count(), back ? 1 : 0);
      assert.doesNotMatch(await address(view), /\$note/, 'the address names no message');
    });
  }

  check('few messages stand at the lower end, below what the room is', { at }, async (view) => {
    await view.page.setViewportSize({ width: 1280, height: 1400 });
    await view.message(PIER).waitFor();
    const frame = await view.timeline.boundingBox();
    const last = await view.atRest(rowOf(view, 'pier'));
    const below = frame.y + frame.height - (last.y + last.height);
    assert.ok(below >= 16 && below <= 40, `${below} px below the newest message`);
    const intro = view.timeline.getByText('Created by');
    assert.ok((await intro.boundingBox()).y < (await rowOf(view, 'survey').boundingBox()).y);
    // A thread has its own beginning.
    await view.world('push', HARBOR, {
      id: '$oak',
      sender: ADA,
      text: 'Oak or pine?',
      threadRoot: '$order',
    });
    await view.page.evaluate((to) => {
      window.location.hash = to;
    }, `/home/${HARBOR}?thread=$order`);
    await view.message('Oak or pine?').waitFor();
    await intro.waitFor({ state: 'detached' });
  });

  check(
    'a name pressed while an edit is saved changes nothing',
    { at, phone: true },
    async (view) => {
      await view.message(PIER).waitFor();
      const sheet = view.page.getByRole('dialog');
      await view.message(PIER).dispatchEvent('contextmenu');
      await sheet.getByRole('button', { name: 'Edit Message', exact: true }).click();
      await view.page.getByText('Editing Message').waitFor();
      await sheet.waitFor({ state: 'detached' });
      await view.composer.tap();
      await view.page.keyboard.press('End');
      await view.page.keyboard.insertText(' at two');
      await view.world('hold', 'timeline.edit');
      await view.button('Send').tap();
      await eventually(async () => (await view.asked('timeline.edit')).length, 1);
      await view.timeline.getByRole('button', { name: 'Ada Quill', exact: true }).last().tap();
      await view.page.waitForTimeout(300);
      assert.equal(await written(view), `${PIER} at two`);
      await view.world('release', 'timeline.edit');
      await view.page.getByText('Editing Message').waitFor({ state: 'detached' });
      await view.timeline.getByRole('button', { name: 'Ada Quill', exact: true }).last().tap();
      await eventually(async () => (await written(view)).trim(), '@Ada Quill');
    }
  );

  check('a thread without its first message gives up after a while', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world(
      'push',
      HARBOR,
      answer('$oak', 'As the survey says', ['$survey', 'The dock survey is back'], {
        threadRoot: '$lost',
      })
    );
    await view.page.evaluate((to) => {
      window.location.hash = to;
    }, `/home/${HARBOR}?thread=$lost`);
    await view.message('As the survey says').waitFor();
    await rowOf(view, 'oak').getByText('The dock survey is back').click();
    await view.page.waitForTimeout(1500);
    assert.match(await address(view), /thread=/, 'its first message can still come');
    await view.sees(view.message('Two berths need planks'), 'the room');
    assert.match(await address(view), /\$survey/);
  });

  check('a picture alone does not move into a group above it', { at: '/home/' }, async (view) => {
    const server = await mediaServer(view.page);
    ['above', 'alone'].forEach((name) => server.has(name, picture(400, 300)));
    const pictured = (name, ts) => ({
      ...message(name, pictureContent(name, { w: 400, h: 300 })),
      ts,
    });
    const note = (index, ts) => ({ id: `$say-${index}`, sender: BRAM, text: `Say ${index}`, ts });
    await view.world(
      'history',
      TRAIL,
      [
        ...Array.from({ length: 40 }, (_, index) => note(index, NOW - 3 * HOUR + index)),
        pictured('above', NOW - 2 * HOUR),
        pictured('alone', NOW - 2 * HOUR + 1000),
        ...Array.from({ length: 5 }, (_, index) => note(100 + index, NOW - HOUR + index)),
      ],
      6
    );
    await view.world('hold', 'timeline.paginate');
    await view.openRoom('Trail Notes');
    await view.sees(rowOf(view, 'alone'));
    await view.world('release', 'timeline.paginate');
    await rowOf(view, 'above').waitFor({ state: 'attached' });
    await view.page.waitForTimeout(300);
    assert.equal(await view.timeline.getByTestId('image-group').count(), 0);
    assert.equal(await rowOf(view, 'alone').count(), 1);
  });

  check('what was only called off is not told', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world('refuse', 'timeline.react', 'Given up', 'cancelled');
    await view.world('refuse', 'room.setPinned', 'Given up', 'cancelled');
    await view.timeline.getByRole('button', { name: /^👍/ }).first().click();
    await eventually(async () => (await view.asked('timeline.react')).length, 1);
    await view.act(TIDES, 'Pin Message');
    await eventually(async () => (await view.asked('room.setPinned')).length, 1);
    await view.page.waitForTimeout(300);
    assert.equal(await view.page.getByText(/was not sent|was not pinned|Given up/).count(), 0);
  });

  check('letters in the box draw no row', { at, before: countRows }, async (view) => {
    await view.message(PIER).waitFor();
    await view.composer.click();
    await view.ready();
    await view.page.waitForTimeout(500);
    const before = await rowsDrawn(view);
    assert.ok(before > 0, 'the rows are counted');
    await view.page.keyboard.type('See you there @ad', { delay: 20 });
    await view.page.waitForTimeout(500);
    assert.equal(await written(view), 'See you there @ad');
    assert.equal(await rowsDrawn(view), before);
    await set(view, { hour24Clock: true });
    await eventually(async () => (await rowsDrawn(view)) > before, true, 'drawn for a setting');
  });

  check('a thread leads nowhere once another room is chosen', { at }, async (view) => {
    const { page } = view;
    await view.message(PIER).waitFor();
    await view.world(
      'push',
      HARBOR,
      answer('$oak', 'As the survey says', ['$survey', 'The dock survey is back'], {
        threadRoot: '$lost',
      })
    );
    // A room in two spaces: which one it opens in is looked up until `releaseRoom`.
    const children = [{ roomId: ATTIC, via: [], suggested: false, ts: 1 }];
    await view.world('setSpaces', [
      { roomId: '!guild:example.org', children },
      { roomId: '!crafts:example.org', children },
    ]);
    await page.locator(`[data-room-id="${ATTIC}"]`).waitFor({ state: 'detached' });
    await view.world('holdRoom', ATTIC);
    await goTo(view, `/home/${HARBOR}?thread=$lost`);
    await view.message('As the survey says').waitFor();
    await rowOf(view, 'oak').getByText('The dock survey is back').click();
    const pressed = Date.now();
    await page.waitForTimeout(1500);
    await page.keyboard.press('ControlOrMeta+k');
    const box = page.getByPlaceholder('Search rooms, direct chats and spaces by name');
    await box.fill('attic');
    await page.locator(`button[data-room-id="${ATTIC}"]`).waitFor();
    await page.keyboard.press('Enter');
    await box.waitFor({ state: 'detached' });
    assert.ok(Date.now() - pressed < 2900, 'chosen while the thread still waits');
    // It waits for 3 seconds, and is on the page still.
    await page.waitForTimeout(Math.max(0, pressed + 3400 - Date.now()));
    assert.match(await address(view), /thread=\$lost/);
    await view.world('releaseRoom', ATTIC);
    await view.message('Boxes are upstairs').waitFor();
    assert.doesNotMatch(await address(view), /survey/);
  });

  check('a thread that was shown is not told of once it is cut off', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world('push', HARBOR, {
      id: '$oak',
      sender: ADA,
      text: 'Oak or pine?',
      threadRoot: '$order',
    });
    await goTo(view, `/home/${HARBOR}?thread=$order`);
    await view.sees(view.message('Oak or pine?'));
    await view.settled('');
    await view.world('cutOff', HARBOR);
    await eventually(() => view.world('followed', HARBOR), 0);
    await view.page.waitForTimeout(1000);
    assert.equal(await view.page.getByText(/could not be opened/).count(), 0);
    await view.sees(view.message('Oak or pine?'));
    await view.world('resume', HARBOR);
    await eventually(async () => (await view.world('followed', HARBOR)) > 0, true);
    await view.sees(view.message('Oak or pine?'));
    assert.match(await address(view), /thread=/);
  });

  check(
    'no rows come and go below while the messages are cut off',
    { at: `/home/${TRAIL}` },
    async (view) => {
      await view.sees(view.message('Trail note 260'));
      const first = view.timeline.getByText('Created by');
      await eventually(async () => {
        await view.wheel(-20_000);
        return view.inSight(first);
      }, true);
      const toCome = view.timeline.locator('[data-newer-placeholder]');
      await toCome.waitFor({ state: 'attached' });
      await view.settled('');
      const rows = () =>
        view.timeline
          .locator('[data-message-id]')
          .evaluateAll((all) => all.map((row) => row.getAttribute('data-message-id')));
      const before = await rows();
      assert.ok(!before.includes('$note-260'), 'the newest is not among them');
      await view.world('cutOff', TRAIL);
      await eventually(() => view.world('followed', TRAIL), 0);
      await eventually(async () => {
        await view.wheel(3_000);
        return view.inSight(toCome);
      }, true);
      await view.page.waitForTimeout(500);
      assert.deepEqual(await rows(), before);
      await view.world('resume', TRAIL);
      await eventually(async () => {
        await view.wheel(3_000);
        return view.inSight(view.message('Trail note 260'));
      }, true);
    }
  );

  check(
    'the way to the unread messages is offered to each account',
    { start: { secondAccount: true } },
    async (view) => {
      await view.world('unread', TRAIL, { messages: 110 });
      await view.world('change', TRAIL, {}, { fullyReadEventId: '$note-150' });
      await view.inUse(false);
      const offer = view.button('Jump to Unread');
      const open = async () => {
        await view.row('Garden Club').click();
        await view.message('Rain is due tonight').waitFor();
        await view.row('Trail Notes').click();
        await view.sees(view.message('Trail note 260'));
      };
      await open();
      await offer.click();
      await view.sees(view.message('Trail note 151'));
      await offer.waitFor({ state: 'detached' });
      await open();
      await view.page.waitForTimeout(1000);
      assert.equal(await offer.count(), 0, 'it was taken');
      const home = view.page.getByLabel('Wren Vale: Home');
      await view.page.getByTestId('account-home').and(home).click();
      await view.page.getByTestId('home-tab').and(home).waitFor();
      await open();
      await offer.waitFor();
    }
  );

  for (const [where, screen, bar, settings] of [
    ['in a window', { viewport: { width: 1280, height: 720 } }, true],
    ['in a narrow one', { viewport: { width: 700, height: 720 } }, false],
    ['on a phone', PHONE, false],
    ['with large letters', { viewport: { width: 1280, height: 720 } }, false, { pageZoom: 200 }],
  ]) {
    check(
      `the messages have ${bar ? 'a' : 'no'} scroll bar ${where}`,
      { at, screen, settings },
      async (view) => {
        await view.message(PIER).waitFor();
        const style = await view.timeline.evaluate((timeline) => ({
          bar: getComputedStyle(timeline).scrollbarWidth !== 'none',
          // Firefox shows none at all while it is tested.
          never: getComputedStyle(document.body).scrollbarWidth === 'none',
          sideways: timeline.scrollWidth - timeline.clientWidth,
        }));
        assert.equal(style.bar, bar && !style.never);
        assert.equal(style.sideways, 0);
      }
    );
  }
});
