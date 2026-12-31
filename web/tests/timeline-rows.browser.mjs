// The rows of a timeline that are no plain message, what stands between the rows
// and what stands over them: their words, what a press does, and how they look.
// In the whole app, on the mock backend.
//
// `TIMELINE_LOOKS=write` notes the looks anew in `fixtures/timeline-looks.json`,
// in Chromium; `TIMELINE_PICTURES` names a folder for pictures of them.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { eventually, mainViewSuite, NOW } from './support/mainView.mjs';
import {
  mediaServer,
  message,
  mxc,
  picture,
  pictureContent,
  rowOf,
} from './support/mediaFiles.mjs';
import { fingerOn } from './support/touch.mjs';
import { paintOf } from './support/paint.mjs';

const HARBOR = '!harbor:example.org';
const TRAIL = '!trail:example.org';
const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const ME = '@robin:example.org';
const DOV = '@dov:example.org';
const at = `/home/${HARBOR}`;
const PIER = 'See you at the pier';
const TIDES = 'High tide is at noon';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const event = (id, sender, body, fields = {}) => ({ id, sender, body, ...fields });
const state = (id, eventType, content, prevContent = {}, stateKey = '') =>
  event(id, ADA, { t: 'state', eventType, stateKey, content, prevContent });
/** WebKit takes the app's paths for a Mac, on whatever system it runs. */
const onMac = ({ context }) =>
  context.addInitScript(() => {
    if (/AppleWebKit/.test(navigator.userAgent) && !/Chrom/.test(navigator.userAgent))
      Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
  });
/** What a row says, on one line, without the time. */
const says = async (view, id) =>
  (await rowOf(view, id).innerText())
    .replace(/\d+:\d+ [AP]M/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** A poll that was ended. */
const LUNCH = {
  t: 'poll',
  eventType: 'org.matrix.msc3381.poll.start',
  content: {},
  poll: {
    question: 'Lunch at the pier?',
    kind: 'disclosed',
    maxSelections: 1,
    answers: [
      { id: 'soup', text: 'Soup' },
      { id: 'salad', text: 'Salad' },
    ],
    votes: [{ answerId: 'soup', count: 2, voters: [BRAM, ADA] }],
    voterCount: 2,
    ownAnswers: [],
    unreadable: 0,
    incomplete: false,
    editable: false,
    hasBeenEdited: false,
    endTs: NOW - 30 * MINUTE,
    endedBy: ADA,
    endEventId: '$lunchover',
  },
};
const pollEnd = (id, pollEventId) =>
  event(id, ADA, {
    t: 'pollEnd',
    eventType: 'org.matrix.msc3381.poll.end',
    content: {},
    pollEventId,
  });
/** The newest reply of a thread, as the message that started it has it. */
const replied = (count, text) => ({
  threadSummary: {
    count,
    latest: text
      ? {
          t: 'ready',
          event: {
            id: '$latest',
            eventId: '$latest',
            sender: BRAM,
            senderProfile: { userId: BRAM, displayName: 'Bram Tenfold' },
            ts: NOW,
            isOwn: false,
            body: {
              t: 'message',
              eventType: 'm.room.message',
              content: { msgtype: 'm.text', body: text },
            },
          },
        }
      : { t: 'pending' },
  },
});

/** A room with one of every row that is no plain message, over four days. */
const EVERY_ROW = [
  { id: '$first', sender: ADA, text: 'We begin on Monday', ts: NOW - 3 * DAY },
  event(
    '$joined',
    DOV,
    {
      t: 'membership',
      userId: DOV,
      change: 'joined',
      content: { membership: 'join', displayname: 'Dov Ashby' },
    },
    { ts: NOW - 3 * DAY + MINUTE }
  ),
  { ...state('$topic', 'm.room.topic', { topic: 'Planks first' }), ts: NOW - 3 * DAY + 2 * MINUTE },
  { ...state('$unknown', 'org.example.berth', { free: 2 }, {}, 'west'), ts: NOW - DAY },
  event(
    '$odd',
    BRAM,
    { t: 'other', eventType: 'org.example.odd', content: {} },
    { ts: NOW - DAY + MINUTE }
  ),
  event('$call', BRAM, { t: 'rtcNotification', declinedBy: [] }, { ts: NOW - DAY + 2 * MINUTE }),
  event(
    '$broken',
    BRAM,
    { t: 'failedToParse', eventType: 'org.example.broken', error: 'no such field' },
    { ts: NOW - DAY + 3 * MINUTE }
  ),
  {
    id: '$edited',
    sender: BRAM,
    text: 'The gate opens at eight',
    ts: NOW - 60 * MINUTE,
    edited: true,
    previousContents: [
      { msgtype: 'm.text', body: 'The gate opens at six' },
      { msgtype: 'm.text', body: 'The gate opens at seven' },
    ],
  },
  {
    id: '$started',
    sender: ADA,
    text: 'Who brings the ladder?',
    ts: NOW - 50 * MINUTE,
    ...replied(3, 'I can, it is in the shed'),
  },
  { id: '$lone', sender: BRAM, text: 'And the paint?', ts: NOW - 49 * MINUTE, ...replied(1) },
  event('$lunch', ADA, LUNCH, { ts: NOW - 40 * MINUTE }),
  { ...pollEnd('$lunchover', '$lunch'), ts: NOW - 30 * MINUTE },
  event('$deleted', BRAM, { t: 'redacted', reason: 'Wrong day' }, { ts: NOW - 20 * MINUTE }),
  event('$locked', BRAM, { t: 'utd', cause: 'unknown' }, { ts: NOW - 19 * MINUTE }),
  {
    ...message('sticker', {}),
    sender: ADA,
    ts: NOW - 10 * MINUTE,
    body: {
      t: 'sticker',
      eventType: 'm.sticker',
      content: {
        body: 'A crab',
        url: mxc('crab'),
        info: { w: 128, h: 128, mimetype: 'image/png' },
      },
    },
  },
  ...['one', 'two', 'three'].map((name, index) => ({
    ...message(name, pictureContent(name, { w: 400, h: 300 })),
    sender: BRAM,
    ts: NOW - (8 - index) * MINUTE,
  })),
  { id: '$after', sender: ADA, text: 'All here now', ts: NOW - 2 * MINUTE },
];

/** Waits until a row stays where it is: what loads above moves it. */
const standsStill = async (view, id) => {
  let before;
  await eventually(async () => {
    const now = JSON.stringify(await rowOf(view, id).boundingBox());
    const same = now === before;
    before = now;
    await view.page.waitForTimeout(150);
    return same;
  }, true);
};

/** Asks for what a message said before: on a phone, in the sheet a long press opens. */
const earlier = async (view, id, phone) => {
  const words = rowOf(view, id).getByText('The gate opens at eight');
  if (phone) {
    const { x, y, height } = await words.boundingBox();
    const touch = await fingerOn(view.page);
    await touch('touchStart', [x + 20, y + height / 2]);
    const show = view.page
      .getByRole('dialog')
      .getByRole('button', { name: 'Show earlier content' });
    await show.waitFor();
    await touch('touchEnd');
    await view.page.waitForTimeout(400);
    await show.tap();
    await view.page.getByRole('dialog').waitFor({ state: 'detached' });
    return;
  }
  await words.click({ button: 'right' });
  await view.choose('Show earlier content');
};

/** The last of the 260 messages in Trail Notes are unread. */
const unreadTrail = async (view, messages) => {
  await view.world('unread', TRAIL, { messages });
  await view.world('change', TRAIL, {}, { fullyReadEventId: `$note-${260 - messages}` });
};

/** Shows that room, with all of its rows in a view as tall. */
const everyRow = async (view) => {
  const server = await mediaServer(view.page);
  server.has('crab', picture(128, 128, [210, 90, 60]));
  ['one', 'two', 'three'].forEach((name, index) =>
    server.has(name, picture(400, 300, [40 + 60 * index, 120, 200 - 40 * index]))
  );
  await view.world('history', HARBOR, EVERY_ROW);
  await view.message('All here now').waitFor();
};

const LOOKS = new URL('./fixtures/timeline-looks.json', import.meta.url);
const writes = process.env.TIMELINE_LOOKS === 'write';
const noted = writes ? {} : JSON.parse(readFileSync(LOOKS, 'utf8'));
/** By how many pixels a place may be off. The other browsers draw letters a little higher or lower. */
const NEAR = /^(webkit|firefox)$/.test(process.env.MAIN_VIEW_TEST_BROWSER ?? '') ? 2 : 1;
/** The same for what is as wide as its letters, where these are drawn otherwise than noted. */
const NEAR_LETTERS = 9;
/** A noted text to know the letters by: its size, weight and width. */
const KNOWN = { words: '11 May 2031 03:01 PM', size: 12, weight: 400, width: 130 };

/** Said already, once for each of the two. */
const told = new Set();
/**
 * Whether the letters here are as wide as the noted ones. Chromium draws them in
 * whole pixels on one machine and in fractions on another, by its font settings.
 */
const lettersAsNoted = async (view) => {
  const width = await view.timeline.evaluate(async (timeline, { words, size, weight }) => {
    const probe = document.createElement('span');
    probe.textContent = words;
    probe.style.cssText = `position: fixed; white-space: nowrap; font-size: ${size}px; font-weight: ${weight}`;
    timeline.append(probe);
    await document.fonts.ready;
    const { width: wide } = probe.getBoundingClientRect();
    probe.remove();
    return wide;
  }, KNOWN);
  const same = Math.abs(width - KNOWN.width) < 0.5;
  if (!told.has(same)) {
    told.add(same);
    const here = `"${KNOWN.words}" is ${width.toFixed(1)} px wide, noted ${KNOWN.width}`;
    console.log(
      same
        ? `Letters as noted (${here}): every place within ${NEAR} px`
        : `Letters of another width (${here}): up to ${NEAR_LETTERS} px for what hangs on them, all else within ${NEAR} px`
    );
  }
  return same;
};

const near = (a, b, by = NEAR) => Math.abs(a - b) <= by;
/** Whether a part stands as noted, where the letters are of another width. */
const standsAsNoted = ({ what, at, system }, then, others) => {
  const [left, top, width, height] = at;
  const [left0, top0, width0, height0] = then;
  // The system's own font is another one there: it stands on the same line.
  if (system)
    return (
      near(left, left0) &&
      near(top + height / 2, top0 + height0 / 2) &&
      near(height, height0, 3) &&
      near(width, width0, width0 / 4)
    );
  if (!near(top, top0) || !near(height, height0)) return false;
  if (what === 'icon' && !near(width, width0)) return false;
  if (!near(left, left0, NEAR_LETTERS) || !near(width, width0, NEAR_LETTERS)) return false;
  // It keeps its left or right edge or its middle, unless words stand beside it.
  const right = left + width;
  const right0 = left0 + width0;
  if (near(left, left0) || near(right, right0) || near(left + right, left0 + right0, 2 * NEAR))
    return true;
  return others.some(
    (other) =>
      other.what !== 'icon' &&
      other.what !== 'box' &&
      other.at[1] < top0 + height0 &&
      other.at[1] + other.at[3] > top0
  );
};
const looksAsNoted = async (view, name, parts) => {
  if (writes) {
    noted[name] = parts.map((all) =>
      all.map(({ what, at: places, look }) => ({ what, at: places, look }))
    );
    return;
  }
  const words = (one) => one.map((all) => all.map(({ what, look }) => `${what}: ${look}`));
  assert.deepEqual(words(parts), words(noted[name]), name);
  const same = await lettersAsNoted(view);
  parts.forEach((all, index) =>
    all.forEach((part, which) => {
      const then = noted[name][index][which].at;
      // Where whole rows and the buttons stand has no look, and hangs on no letters.
      const isNear =
        same || !part.look
          ? part.at.every((place, side) => near(place, then[side]))
          : standsAsNoted(
              part,
              then,
              noted[name][index].filter((_, other) => other !== which)
            );
      assert.ok(isNear, `${name}, ${part.what}: ${part.at} and not ${then}`);
    })
  );
};
/** The buttons over the timeline: where they stand in it, and what they paint. */
const floats = async (view) => {
  const box = await view.timeline.boundingBox();
  const all = view.page.locator('[data-timeline-float]');
  const stand = await all.evaluateAll(
    (each, from) =>
      each.map((one) => {
        const { left, top, right, bottom } = one.getBoundingClientRect();
        const middle = (left + right) / 2 - (from.x + from.width / 2);
        return {
          what: 'from the middle, the top and the bottom of the view',
          at: [middle, top - from.y, from.y + from.height - bottom].map(Math.round),
          look: '',
        };
      }),
    box
  );
  return [stand, ...(await paintOf(view.page.locator('body'), '[data-timeline-float]'))];
};
/** A picture of what is in view, or of one place, where pictures are asked for. */
const pictured = async (view, name, clip) => {
  const folder = process.env.TIMELINE_PICTURES;
  if (folder) await view.page.screenshot({ path: `${folder}/${name}.png`, clip });
};

const hidden = { at, settings: { showHiddenEvents: true } };
const POLL_END = 'org.matrix.msc3381.poll.end';
/** A message as an answer to it names it. */
const summaryLike = (eventId, body) => ({
  id: eventId,
  eventId,
  sender: ADA,
  ts: NOW - 20 * MINUTE,
  isOwn: false,
  body,
});
const BROKEN = 'Bram Tenfold sent an Org example broken event';

await mainViewSuite((check) => {
  check('an event that cannot be read has a line of its own', hidden, async (view) => {
    await view.message(PIER).waitFor();
    await view.world('setRaw', '$broken', { type: 'org.example.broken', state_key: 'west' });
    await view.world(
      'push',
      HARBOR,
      event('$broken', BRAM, {
        t: 'failedToParse',
        eventType: 'org.example.broken',
        error: 'no such field',
      })
    );
    await rowOf(view, 'broken').waitFor();
    assert.equal(await says(view, 'broken'), `${BROKEN} org.example.broken`);
    // Its state key is looked for in what the homeserver sent.
    const about = rowOf(view, 'broken').locator('[title^="org.example.broken"]');
    await eventually(() => about.getAttribute('title'), 'org.example.broken\nstate key: west');
    assert.deepEqual(await view.asked('event.raw'), [{ roomId: HARBOR, eventId: '$broken' }]);
  });

  check(
    'where that is not to be had, the line stays as it is',
    { at, settings: { developerTools: true, showHiddenEvents: true } },
    async (view) => {
      await view.message(PIER).waitFor();
      await view.world('refuse', 'event.raw');
      await view.world(
        'push',
        HARBOR,
        event('$broken', BRAM, {
          t: 'failedToParse',
          eventType: 'org.example.broken',
          error: 'no such field',
        })
      );
      await rowOf(view, 'broken').waitFor();
      await eventually(async () => (await view.asked('event.raw')).length, 1);
      await view.page.waitForTimeout(300);
      assert.equal(await says(view, 'broken'), `${BROKEN} org.example.broken $broken`);
    }
  );

  check('calls and what nobody has words for are told', hidden, async (view) => {
    await view.message(PIER).waitFor();
    await view.world(
      'push',
      HARBOR,
      event('$ring', BRAM, { t: 'rtcNotification', declinedBy: [] }),
      event('$invite', ADA, { t: 'callInvite' }),
      state('$berth', 'org.example.berth', { free: 2 }, {}, 'west')
    );
    await eventually(() => says(view, 'ring'), 'Bram Tenfold started a call');
    assert.equal(await says(view, 'invite'), 'Ada Quill started a call');
    assert.equal(
      await says(view, 'berth'),
      'Ada Quill updated Org example berth org.example.berth'
    );
    const about = rowOf(view, 'berth').locator('[title^="org.example.berth"]');
    assert.equal(await about.getAttribute('title'), 'org.example.berth\nstate key: west');
  });

  check('messages with unusual content are shown properly', hidden, async (view) => {
    const server = await mediaServer(view.page);
    server.has('sound', picture(200, 150));
    await view.message(PIER).waitFor();
    const odd = [
      null,
      [],
      'words',
      7,
      {},
      { msgtype: {} },
      { msgtype: 'm.text', body: null, format: 'org.matrix.custom.html', formatted_body: 5 },
      { msgtype: 'm.emote', body: ['a'], 'm.mentions': 'all', 'm.relates_to': 4 },
      { msgtype: 'm.image' },
      { msgtype: 'm.image', body: 5, filename: {}, url: 7, file: 'a file', info: null },
      { msgtype: 'm.image', body: 'odd', url: mxc('sound'), info: { w: 'a', h: [], mimetype: 3 } },
      { msgtype: 'm.image', body: {}, file: { url: mxc('sound'), key: null, hashes: 1 } },
      { msgtype: 'm.image', url: mxc('sound'), info: { thumbnail_info: 1, thumbnail_file: 2 } },
      { msgtype: 'm.video', body: 1, url: mxc('none'), info: 'long' },
      { msgtype: 'm.audio', body: null, url: 3, info: { duration: 'long' } },
      { msgtype: 'm.file', body: [], file: null, info: [] },
      { msgtype: 'm.location', body: 1, geo_uri: 5 },
    ];
    const kinds = [
      (content) => ({ t: 'message', eventType: 'm.room.message', content }),
      (content) => ({ t: 'sticker', eventType: 'm.sticker', content }),
      (content) => ({ t: 'other', eventType: 'org.example.odd', content }),
      (content) => ({ t: 'pollEnd', eventType: POLL_END, content, pollEventId: '$none' }),
      (content) => ({ ...LUNCH, content }),
      ...['m.room.topic', 'm.room.power_levels', 'm.room.pinned_events', 'm.room.server_acl'].map(
        (eventType) => (content) => ({
          t: 'state',
          eventType,
          stateKey: '',
          content,
          prevContent: content,
        })
      ),
    ];
    const events = kinds.flatMap((bodyOf, kind) =>
      odd.map((content, index) =>
        event(`$odd-${kind}-${index}`, index % 2 ? ADA : ME, bodyOf(content), {
          previousContents: [content],
          edited: index % 3 === 0,
          ...(index % 4 === 1 && {
            inReplyTo: {
              eventId: '$before',
              event: { t: 'ready', event: summaryLike('$before', bodyOf(content)) },
            },
          }),
        })
      )
    );
    await view.world('push', HARBOR, ...events, {
      ...message('sound', pictureContent('sound', { w: 200, h: 150 })),
      sender: ADA,
    });
    await view.world('push', HARBOR, { id: '$end', sender: BRAM, text: 'Still here' });
    await view.sees(view.message('Still here'));
    // Past every one of them, up to what was said before.
    const told = new Set();
    const failed = () =>
      view.timeline
        .getByText('display this message')
        .evaluateAll((all) =>
          all.map((one) => one.closest('[data-item-id]')?.textContent ?? one.textContent)
        );
    for (let turn = 0; turn < 60; turn += 1) {
      (await failed()).forEach((one) => told.add(one));
      if (await view.message(PIER).count()) break;
      await view.timeline.evaluate((scroll) => scroll.scrollBy(0, -500));
      await view.page.waitForTimeout(60);
    }
    await view.message(PIER).scrollIntoViewIfNeeded();
    await view.sees(view.message(PIER));
    (await failed()).forEach((one) => told.add(one));
    assert.deepEqual([...told], []);
    await view.button('Jump to Latest').click();
    await view.sees(view.message('Still here'));
    // The newest of the user's own is found and edited, and a picture is opened.
    await view.composer.click();
    await view.page.keyboard.press('ArrowUp');
    await view.page.locator('[data-slate-editor]:not([data-editable-name])').waitFor();
    await view.page.keyboard.press('Escape');
    // The view may be at the end already, where there is nothing to press.
    await view.page.waitForTimeout(500);
    const fromEnd = () =>
      view.timeline.evaluate((one) => one.scrollHeight - one.clientHeight - one.scrollTop);
    if ((await fromEnd()) > 100) await view.button('Jump to Latest').click();
    await view.sees(view.message('Still here'));
    await rowOf(view, 'sound').locator('img[title]').first().click();
    await view.page.getByRole('button', { name: 'Close image viewer' }).waitFor();
    await view.page.keyboard.press('ArrowLeft');
    await view.page.waitForTimeout(500);
    await view.page.getByRole('button', { name: 'Close image viewer' }).click();
    await view.sees(view.message('Still here'));
  });

  check(
    'an event that shows nothing leaves no trace, and the room is read past it',
    { at: '/home/', settings: { showHiddenEvents: true } },
    async (view) => {
      await view.world('push', HARBOR, state('$pins', 'm.room.pinned_events', { pinned: [] }));
      await view.openRoom('Harbor Plans');
      await view.sees(view.message(PIER));
      await eventually(async () => (await view.asked('timeline.markRead')).at(-1)?.upTo, '$pins');
      assert.equal(await rowOf(view, 'pins').count(), 0);
      const lines = await view.lines();
      assert.equal(lines.at(-1), PIER, lines.join());
    }
  );

  check('messages that were pinned show under the line at full strength', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world(
      'push',
      HARBOR,
      state('$pinned', 'm.room.pinned_events', { pinned: ['$pier', '$tides'] }),
      state('$topic', 'm.room.topic', { topic: 'Planks first' })
    );
    const line = rowOf(view, 'pinned');
    await line.getByText(PIER).waitFor();
    await line.getByText(TIDES).waitFor();
    /** How strong a text is drawn, with all that is around it in its row, and whether that is a paragraph. */
    const drawn = (text) =>
      text.evaluate((one) => {
        const button = one.closest('button');
        let strength = 1;
        for (let up = button ?? one; up && !up.hasAttribute('data-item-id'); up = up.parentElement)
          strength *= Number(getComputedStyle(up).opacity);
        return { strength: strength.toFixed(2), button: !!button, within: !!button?.closest('p') };
      });
    for (const words of [PIER, TIDES])
      assert.deepEqual(await drawn(line.getByText(words)), {
        strength: '1.00',
        button: true,
        within: false,
      });
    // A plain text is a little fainter.
    const topic = await drawn(rowOf(view, 'topic').getByText('Planks first'));
    assert.deepEqual([topic.strength, topic.button], ['0.90', false]);
  });

  check('what a message said before is shown and hidden again', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world('patch', HARBOR, '$tides', {
      edited: true,
      previousContents: [
        { msgtype: 'm.text', body: 'High tide is at ten' },
        { msgtype: 'm.text', body: 'High tide is at eleven' },
        { msgtype: 'm.text', body: 'High tide is at ten' },
        { msgtype: 'm.text', body: TIDES },
      ],
    });
    const row = rowOf(view, 'tides');
    await row.getByText(TIDES).click({ button: 'right' });
    await view.choose('Show earlier content');
    await view.message('High tide is at eleven').waitFor();
    // The oldest first, each once, and what it says now below them.
    const shown = (await row.innerText()).split('\n').filter((line) => line.startsWith('High'));
    assert.deepEqual(
      shown.map((line) => line.trim()),
      ['High tide is at ten', 'High tide is at eleven', `${TIDES} (edited)`]
    );
    await row.getByText(TIDES).click({ button: 'right' });
    await view.choose('Hide earlier content');
    await view.message('High tide is at eleven').waitFor({ state: 'detached' });

    // Deleted, it can still be read here, as it was sent.
    await view.world('patch', HARBOR, '$tides', {
      body: { t: 'redacted' },
      edited: false,
      previousContents: [],
    });
    await row.getByText('This message has been deleted').waitFor();
    await row.getByText('This message has been deleted').click({ button: 'right' });
    await view.choose('Show earlier content');
    await row.getByText(TIDES, { exact: true }).waitFor();
  });

  check('what a spoiler hid is not told once the message is deleted', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world(
      'push',
      HARBOR,
      event('$code', BRAM, {
        t: 'message',
        eventType: 'm.room.message',
        content: {
          msgtype: 'm.text',
          body: 'The code is 1234',
          format: 'org.matrix.custom.html',
          formatted_body: 'The code is <span data-mx-spoiler>1234</span>',
        },
      })
    );
    const row = rowOf(view, 'code');
    await row.getByText('The code is').waitFor();
    await view.world('patch', HARBOR, '$code', { body: { t: 'redacted' } });
    await row.getByText('This message has been deleted').click({ button: 'right' });
    await view.choose('Show earlier content');
    await row.getByText('The code is [Spoiler]').waitFor();
    assert.ok(!(await row.innerText()).includes('1234'));
  });

  check('a picture keeps its row as another joins it and goes again', { at }, async (view) => {
    const server = await mediaServer(view.page);
    ['one', 'two'].forEach((name) => server.has(name, picture(400, 300, [40, 120, 200])));
    const sent = (name, ts) => ({
      ...message(name, pictureContent(name, { w: 400, h: 300 })),
      sender: DOV,
      ts,
    });
    await view.message(PIER).waitFor();
    await view.world('push', HARBOR, sent('one', NOW - 2000));
    const row = rowOf(view, 'one');
    await row.locator('img[title]').waitFor();
    await row.locator('[data-copy="name"]').focus();
    const held = await row.evaluateHandle((one) => ({
      row: one,
      name: document.activeElement,
      parts: [one, ...one.querySelectorAll('[data-user-id], time')],
    }));
    const stays = () =>
      held.evaluate(({ row: one, name, parts }) => ({
        parts: parts.length,
        here: parts.filter((part) => part.isConnected && one.contains(part)).length,
        focused: document.activeElement === name && name?.getAttribute('data-copy') === 'name',
      }));
    const before = await stays();
    assert.deepEqual(before, { parts: 4, here: 4, focused: true });

    const group = row.getByTestId('image-group');
    await view.world('push', HARBOR, sent('two', NOW - 1000));
    await group.waitFor();
    assert.deepEqual(await stays(), before, 'as a group');
    await view.world('patch', HARBOR, '$two', { body: { t: 'redacted' } });
    await group.waitFor({ state: 'detached' });
    assert.deepEqual(await stays(), before, 'alone again');
  });

  check('a thread is told of at the message it started with', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world('patch', HARBOR, '$pier', replied(1));
    const chip = view.timeline.locator('[data-thread-root="$pier"]');
    await eventually(async () => (await chip.innerText()).trim(), '1 reply');
    await view.world('patch', HARBOR, '$pier', replied(12, 'Bring the long rope. '.repeat(30)));
    await eventually(
      async () => (await chip.innerText()).replace(/\s+/g, ' ').slice(0, 45),
      '12 replies Bram Tenfold: Bring the long rope.'
    );
    // One line, as wide as there is room for.
    const { width, height } = await chip.boundingBox();
    const room = await view.timeline.boundingBox();
    assert.ok(width < room.width && height < 40, `${width} by ${height}`);
    await chip.click();
    await view.page.getByTestId('thread-header').waitFor();
  });

  check('where a poll was ended, its result stands', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world('push', HARBOR, event('$lunch', ADA, LUNCH), pollEnd('$lunchover', '$lunch'));
    const card = rowOf(view, 'lunchover');
    await card.getByText('Lunch at the pier?').waitFor();
    assert.equal(await card.getByRole('button', { name: 'End poll' }).count(), 0);
    // An end that did not go out says only that, with what can be done about it.
    await view.world('push', HARBOR, {
      ...pollEnd('$early', '$nowhere'),
      sender: ME,
      eventId: null,
      sendState: { t: 'failed', reason: { t: 'other' }, error: '' },
    });
    await view.timeline.getByText('Poll ended', { exact: true }).last().waitFor();
  });

  check('missing messages take as much room in every state', { at }, async (view) => {
    await view.message(PIER).waitFor();
    const gap = view.timeline.locator('[data-timeline-gap]');
    const height = async () => Math.round((await gap.boundingBox()).height);
    await view.world('hold', 'timeline.fillGap');
    await view.world('patch', HARBOR, '$tides', { gapBefore: true });
    await view.message('Loading missing messages…').waitFor();
    const loading = await height();
    await view.world('refuse', 'timeline.fillGap');
    await view.world('release', 'timeline.fillGap');
    await view.message('Could not load the missing messages. Try again').waitFor();
    assert.equal(await height(), loading);
  });

  [0, 1].forEach((messageLayout) =>
    check(
      `what stands for older messages stays as it is, ${messageLayout ? 'compact' : 'modern'}`,
      { at, settings: { messageLayout } },
      async (view) => {
        await view.message(PIER).waitFor();
        await view.world('hold', 'timeline.paginate');
        await view.openRoom('Trail Notes');
        const older = view.timeline.locator('[data-older-placeholders]');
        await older.waitFor();
        const widths = () =>
          older.evaluate((all) =>
            [...all.querySelectorAll('*')].map((one) => one.getBoundingClientRect().width)
          );
        assert.equal(await older.locator('> *').count(), messageLayout ? 5 : 3);
        const before = await widths();
        await view.world('push', TRAIL, { id: '$new', sender: ADA, text: 'One more' });
        await view.message('One more').waitFor();
        assert.deepEqual(await widths(), before);
      }
    )
  );

  check('what brings the view up holds before the browser has told of it', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world(
      'push',
      HARBOR,
      { id: '$mine', sender: ME, text: 'Mine to edit' },
      ...Array.from({ length: 60 }, (_, n) => ({
        id: `$later${n}`,
        sender: ADA,
        text: `Later ${n}`,
      }))
    );
    await view.sees(view.message('Later 59'));
    // The edit is closed in the moment its message was brought into view.
    await view.page.evaluate(() => {
      const bring = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function once(...how) {
        Element.prototype.scrollIntoView = bring;
        bring.apply(this, how);
        document.querySelector('[data-slate-editor]:not([data-editable-name])')?.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            code: 'Escape',
            keyCode: 27,
            bubbles: true,
          })
        );
      };
    });
    await view.composer.click();
    await view.page.keyboard.press('ArrowUp');
    await view.button('Jump to Latest').waitFor();
    await view.page.waitForTimeout(500);
    await view.sees(view.message('Mine to edit'));
    assert.equal(
      await view.page.locator('[data-slate-editor]:not([data-editable-name])').count(),
      0
    );
    // It no longer goes on with the room.
    await view.world('push', HARBOR, { id: '$last', sender: ADA, text: 'After all that' });
    await view.page.waitForTimeout(500);
    await view.sees(view.message('Mine to edit'));
    await view.button('Jump to Latest').click();
    await view.sees(view.message('After all that'));
  });

  check('a room moved up as it opens stays there', { at: '/home/' }, async (view) => {
    for (const frames of [1, 2, 3, 6]) {
      await view.world(
        'history',
        TRAIL,
        Array.from({ length: 40 }, (_, n) => ({
          id: `$before${n}`,
          sender: ADA,
          text: `Before ${n}`,
          ts: NOW - (400 - n) * 1000,
        }))
      );
      await view.page.evaluate((after) => {
        const w = /** @type {any} */ (window);
        w.movedUp = false;
        let left = -1;
        const tick = () => {
          const scroll = document.querySelector('[data-testid="timeline"]');
          // Of the room that opens, not of the one that is left.
          const opened =
            scroll?.hasAttribute('data-timeline-placed') &&
            scroll.textContent?.includes('Before 39');
          if (left < 0 && opened) left = after;
          if (scroll && left === 0) {
            scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -600, bubbles: true }));
            scroll.scrollTop = 0;
            w.movedUp = true;
            return;
          }
          if (left > 0) left -= 1;
          requestAnimationFrame(tick);
        };
        tick();
      }, frames);
      await view.page.locator(`[data-room-id="${TRAIL}"]`).first().click();
      await view.page.waitForFunction(() => /** @type {any} */ (window).movedUp);
      await view.page.waitForTimeout(500);
      // The first row in view, and how far the view is from the end.
      const place = () =>
        view.timeline.evaluate((scroll) => {
          const { top } = scroll.getBoundingClientRect();
          const row = [...scroll.querySelectorAll('[data-item-id]')].find(
            (one) => one.getBoundingClientRect().bottom > top
          );
          return {
            row: row?.getAttribute('data-item-id'),
            at: Math.round((row?.getBoundingClientRect().top ?? NaN) - top),
            end: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop,
          };
        });
      const moved = await place();
      assert.ok(moved.end > 200, `after ${frames} frames: ${JSON.stringify(moved)}`);
      await view.world('push', TRAIL, { id: `$new${frames}`, sender: ADA, text: 'Newest of all' });
      await view.page.waitForTimeout(300);
      const { row, at: rowAt } = await place();
      assert.deepEqual([row, rowAt], [moved.row, moved.at], `after ${frames} frames, as one came`);
      await view.page.locator(`[data-room-id="${HARBOR}"]`).first().click();
      await view.message(PIER).waitFor();
    }
  });

  // WebKit on a Mac can tell for some frames where the view was before the page moved it.
  for (const told of [
    'late for certain',
    'late as the rows change twice in a frame',
    'as the browser tells it',
  ])
    check(
      `a room read to its end goes on as messages come one after another, the place ${told}`,
      { at, before: onMac },
      async (view) => {
        // Chromium names itself after WebKit, too.
        const { userAgent } = await view.page.evaluate(() => ({ userAgent: navigator.userAgent }));
        if (!/AppleWebKit/.test(userAgent) || /Chrom/.test(userAgent)) return;
        await view.message(PIER).waitFor();
        await view.world(
          'push',
          HARBOR,
          ...Array.from({ length: 50 }, (_, n) => ({
            id: `$early${n}`,
            sender: ADA,
            text: `Early ${n}`,
          }))
        );
        await view.sees(view.message('Early 49'));
        await view.timeline.hover();
        const isLate = told !== 'as the browser tells it';
        const isTwice = told.includes('twice');
        let twiceInAll = 0;
        for (let round = 0; round < 6; round += 1) {
          await view.page.mouse.wheel(0, -900);
          await view.button('Jump to Latest').waitFor();
          await view.page.waitForTimeout(300);
          await view.page.evaluate((late) => {
            const w = /** @type {any} */ (window);
            const scroll = document.querySelector('[data-testid="timeline"]');
            const own = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
            if (!scroll || !own?.get || !own.set) throw new Error('no timeline');
            const at = () => own.get?.call(scroll);
            w.late = 0;
            w.twice = 0;
            let before;
            let held;
            let move = 0;
            // Right after a far move by the page its position is known. From the next
            // frame on it is the one from before, until the browser has caught up.
            const moves = (how) => {
              const from = held ?? before ?? at();
              const last = at();
              held = undefined;
              how();
              const to = at();
              if (before !== undefined && Math.abs(to - last) >= 1) w.twice += 1;
              if (Math.abs(to - from) < 200) return;
              move += 1;
              const mine = move;
              // Until the next frame, another move begins there, too.
              before = from;
              let frames = 0;
              const next = () => {
                if (mine !== move) return;
                frames += 1;
                before = undefined;
                if (!late) {
                  if (at() < to - 100) w.late += 1;
                } else {
                  held = frames < 6 ? from : undefined;
                  if (frames === 1) w.late += 1;
                  scroll.dispatchEvent(new Event('scroll'));
                }
                if (frames < 6) requestAnimationFrame(next);
              };
              requestAnimationFrame(next);
            };
            Object.defineProperty(scroll, 'scrollTop', {
              configurable: true,
              get: () => held ?? at(),
              set: (to) => moves(() => own.set?.call(scroll, to)),
            });
            scroll.scrollTo = (...how) =>
              moves(() => Element.prototype.scrollTo.apply(scroll, how));
            scroll.scrollBy = (...how) =>
              moves(() => Element.prototype.scrollBy.apply(scroll, how));
          }, isLate);
          const burst = Array.from({ length: 5 }, (_, n) => ({
            id: `$burst${round}-${n}`,
            sender: n % 2 ? ADA : BRAM,
            text: Array.from({ length: 14 }, (__, line) => `Burst ${round} ${n} ${line}`).join(
              '\n'
            ),
          }));
          // They come from when the end is reached, each a frame or two after the one before.
          const come = view.page.evaluate(async ([room, events, grow]) => {
            const frame = () =>
              new Promise((done) => {
                requestAnimationFrame(done);
              });
            const jump = () =>
              [...document.querySelectorAll('button')].some((button) =>
                button.textContent?.includes('Jump to Latest')
              );
            // Each grows a little as soon as it is drawn, still in that frame.
            const grown = new Set();
            const grows = new MutationObserver(() => {
              events.forEach(({ id }) => {
                const row = document.querySelector(`[data-message-id="${id}"]`);
                if (!(row instanceof HTMLElement) || grown.has(id)) return;
                grown.add(id);
                row.style.paddingBottom = '40px';
              });
            });
            if (grow) grows.observe(document.body, { childList: true, subtree: true });
            while (jump()) await frame();
            for (const one of events) {
              /** @type {any} */ (window).world.push(room, one);
              await frame();
              await frame();
            }
            grows.disconnect();
          }, /** @type {const} */ ([HARBOR, burst, isTwice]));
          await view.page.mouse.wheel(0, 4000);
          // Every other time the wheel turns on at the end.
          if (!isLate && round % 2)
            for (let turn = 0; turn < 20; turn += 1) await view.page.mouse.wheel(0, 60);
          await come;
          await view.page.waitForTimeout(500);
          const { late, twice, end } = await view.timeline.evaluate((scroll) => {
            Reflect.deleteProperty(scroll, 'scrollTop');
            Reflect.deleteProperty(scroll, 'scrollTo');
            Reflect.deleteProperty(scroll, 'scrollBy');
            return {
              late: /** @type {any} */ (window).late,
              twice: /** @type {any} */ (window).twice,
              end: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop,
            };
          });
          if (isLate) assert.ok(late > 0, 'nothing was told late');
          twiceInAll += twice;
          assert.ok(end < 2, `round ${round}: ${end} px from the end, ${late} told late`);
          await view.world('push', HARBOR, {
            id: `$then${round}`,
            sender: ADA,
            text: `Then ${round}`,
          });
          await view.sees(view.message(`Then ${round}`));
          assert.equal(await view.button('Jump to Latest').count(), 0);
        }
        if (isTwice) assert.ok(twiceInAll > 0, 'no frame had two moves');
      }
    );

  // Browsers scroll by a turn of the wheel bit by bit, and stop once the page moves the view.
  for (const { as, text } of [
    { as: 'as the app draws', text: 'Said otherwise' },
    { as: 'as a message grows', text: 'Said otherwise\nin two lines' },
  ])
    check(`a turn of the wheel up goes on after its first pixel, ${as}`, { at }, async (view) => {
      await view.message(PIER).waitFor();
      await view.world(
        'push',
        HARBOR,
        ...Array.from({ length: 50 }, (_, n) => ({
          id: `$many${n}`,
          sender: ADA,
          text: `Many ${n}`,
        }))
      );
      await view.sees(view.message('Many 49'));
      // The one before is over.
      await view.page.waitForTimeout(1_000);
      const { from, to } = await view.timeline.evaluate(
        async (scroll, { room, body }) => {
          const frame = () =>
            new Promise((done) => {
              requestAnimationFrame(done);
            });
          await frame();
          scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -900, bubbles: true }));
          scroll.scrollTop -= 1;
          const first = scroll.scrollTop;
          const content = { msgtype: 'm.text', body };
          /** @type {any} */ (window).world.patch(room, '$many48', {
            body: { t: 'message', content },
          });
          while (!scroll.textContent?.includes('Said otherwise')) await frame();
          for (let n = 0; n < 5; n += 1) await frame();
          return { from: first, to: scroll.scrollTop };
        },
        { room: HARBOR, body: text }
      );
      assert.equal(to, from, 'the app leaves the view where the wheel has it');
      await view.timeline.evaluate((scroll) => {
        scroll.scrollTop -= 400;
      });
      await view.button('Jump to Latest').waitFor();
    });

  for (const { up, scale } of [
    { up: 1, scale: 1 },
    { up: 1.5, scale: 2 },
  ])
    for (const { as, wait, hold = 0 } of [
      { as: 'with a message at once', wait: 0 },
      { as: 'with a message later', wait: 1_000 },
      { as: 'with a message long before the browser tells', wait: 0, hold: 1_200 },
    ])
      check(
        `after a turn of the wheel by ${up} px the room is still followed, ${as}`,
        { at, screen: { deviceScaleFactor: scale } },
        async (view) => {
          await view.message(PIER).waitFor();
          await view.world(
            'push',
            HARBOR,
            ...Array.from({ length: 50 }, (_, n) => ({
              id: `$many${n}`,
              sender: ADA,
              text: `Many ${n}`,
            }))
          );
          await view.sees(view.message('Many 49'));
          await view.page.waitForTimeout(1_000);
          await view.timeline.evaluate(
            async (scroll, { room, by, later, held }) => {
              await new Promise((done) => {
                requestAnimationFrame(done);
              });
              if (held) {
                const stop = (event) => event.stopImmediatePropagation();
                window.addEventListener('scroll', stop, true);
                setTimeout(() => {
                  window.removeEventListener('scroll', stop, true);
                  scroll.dispatchEvent(new Event('scroll'));
                }, held);
              }
              const end = scroll.scrollTop;
              scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -by, bubbles: true }));
              scroll.scrollTop = end - by;
              // Not every browser has places between two pixels.
              if (end - scroll.scrollTop >= 2) scroll.scrollTop = end - 1;
              if (later)
                await new Promise((done) => {
                  setTimeout(done, later);
                });
              const text = Array.from({ length: 14 }, (_, line) => `After it ${line}`).join('\n');
              const { world } = /** @type {any} */ (window);
              world.push(room, { id: '$after', sender: '@ada:example.org', text });
            },
            { room: HARBOR, by: up, later: wait, held: hold }
          );
          if (hold) await view.page.waitForTimeout(hold + 300);
          await rowOf(view, 'after').waitFor({ state: 'attached' });
          await eventually(
            () =>
              view.timeline.evaluate(
                (scroll) => scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 2
              ),
            true,
            'the end is in view'
          );
          assert.equal(await view.button('Jump to Latest').count(), 0);
        }
      );

  check('a press on Jump to Latest leaves the message box its focus', {}, async (view) => {
    await view.openRoom('Trail Notes');
    await view.sees(view.message('Trail note 260'));
    await view.composer.click();
    await view.wheel(-1500);
    const jump = view.button('Jump to Latest');
    await jump.waitFor();
    const focused = () => view.composer.evaluate((box) => box.contains(document.activeElement));
    assert.ok(await focused());
    await view.page.evaluate(() => {
      window.addEventListener('focusout', () => {
        /** @type {any} */ (window).lostFocus = true;
      });
    });
    await jump.click();
    await view.sees(view.message('Trail note 260'));
    assert.ok(await focused());
    assert.equal(await view.page.evaluate(() => /** @type {any} */ (window).lostFocus), undefined);
  });

  for (const theme of ['light', 'dark'])
    for (const layout of ['modern', 'compact'])
      for (const width of ['wide', 'phone']) {
        const name = `${theme}-${layout}-${width}`;
        const phone = width === 'phone';
        const settings = {
          useSystemTheme: false,
          themeId: `${theme}-theme`,
          messageLayout: layout === 'compact' ? 1 : 0,
          showHiddenEvents: true,
        };
        const tall = { viewport: { width: phone ? 390 : 1280, height: 2600 } };
        // The letters of another system are not as wide.
        const notOnMac = 'fonts like those of the build machine';
        check(
          `rows look as they did: ${name}`,
          { at: phone ? '/home/' : at, phone, settings, screen: tall, notOnMac },
          async (view) => {
            if (phone) await view.openRoom('Harbor Plans');
            await view.message(PIER).waitFor();
            await everyRow(view);
            const row = (id) => rowOf(view, id);
            await eventually(
              () =>
                view.timeline
                  .locator('img[title]')
                  .evaluateAll((all) => all.filter((one) => one.naturalWidth > 0).length >= 2),
              true
            );
            await standsStill(view, 'edited');
            // With what was said before, as it shows once asked for.
            await earlier(view, 'edited', phone);
            await view.message('The gate opens at six').waitFor();
            await view.world('refuse', 'timeline.fillGap');
            await view.world('patch', HARBOR, '$edited', { gapBefore: true });
            await view.message('Could not load the missing messages. Try again').waitFor();
            await view.page.mouse.move(2, 2);
            await view.page.waitForTimeout(400);
            await pictured(view, `rows-${name}`);
            const lines = ['joined', 'topic', 'unknown', 'odd', 'call', 'broken'];
            const parts = [];
            for (const id of lines)
              if (await row(id).count())
                parts.push(...(await paintOf(view.timeline, `[data-message-id="$${id}"]`)));
            parts.push(...(await paintOf(view.timeline, '[data-thread-root]')));
            parts.push(...(await paintOf(view.timeline, '[data-timeline-gap]')));
            parts.push(...(await paintOf(view.timeline, '[data-message-id="$edited"]')));
            // A line stands by itself, as the rows do.
            await view.timeline.evaluate((timeline) => {
              const rows = timeline.querySelector('[data-item-id]')?.parentElement;
              timeline.querySelectorAll('[data-testid="day-divider"]').forEach((day) => {
                let line = day;
                while (line.parentElement && line.parentElement !== rows) line = line.parentElement;
                line.setAttribute('data-day-line', '');
              });
            });
            parts.push(...(await paintOf(view.timeline, '[data-day-line]')));
            // Where each row stands below the first, and how high it is.
            const stands = await view.timeline.evaluate((timeline) => {
              const rows = [...timeline.querySelectorAll('[data-item-id]')].filter(
                (one) => !one.parentElement?.closest('[data-item-id]')
              );
              const top = rows[0].getBoundingClientRect().top;
              return rows.map((one) => {
                const box = one.getBoundingClientRect();
                return {
                  what: one.getAttribute('data-message-id') ?? '',
                  at: [box.left, box.top - top, box.width, box.height].map(Math.round),
                  look: '',
                };
              });
            });
            await looksAsNoted(view, `rows ${name}`, [stands, ...parts]);
          }
        );
        check(
          `the line above what is new looks as it did: ${name}`,
          { phone, settings, notOnMac },
          async (view) => {
            await unreadTrail(view, 30);
            await view.openRoom('Trail Notes 30 unread messages');
            await view.sees(view.message('New Messages'));
            await view.page.mouse.move(2, 2);
            await view.page.waitForTimeout(400);
            await pictured(view, `line-${name}`);
            await looksAsNoted(
              view,
              `line ${name}`,
              await paintOf(view.timeline, '[data-new-divider]')
            );
          }
        );
        check(
          `buttons over the messages look as they did: ${name}`,
          { phone, settings, notOnMac },
          async (view) => {
            await unreadTrail(view, 110);
            await view.inUse(false);
            await view.openRoom('Trail Notes 110 unread messages');
            await view.button('Mark as Read').waitFor();
            await view.page.mouse.move(2, 2);
            await view.page.waitForTimeout(400);
            await pictured(view, `offer-${name}`);
            await looksAsNoted(view, `offer ${name}`, await floats(view));
            await view.world('refuse', 'timeline.paginate');
            for (let turn = 0; turn < 40; turn += 1) {
              // A phone has no wheel.
              if (phone) await view.timeline.evaluate((scroll) => scroll.scrollBy(0, -600));
              else await view.wheel(-600);
              await view.page.waitForTimeout(20);
            }
            await view.sees(view.message('Could not load older messages. Try again'));
            await view.button('Jump to Latest').waitFor();
            await view.page.mouse.move(2, 2);
            await view.page.waitForTimeout(400);
            await pictured(view, `top-${name}`);
            const parts = await paintOf(view.timeline, '[data-older-failed]');
            parts.push(...(await floats(view)));
            await looksAsNoted(view, `buttons ${name}`, parts);
          }
        );
      }

  // One part of the page to a line.
  if (writes)
    check('noted', {}, async () => {
      const scenes = Object.entries(noted).map(
        ([name, parts]) =>
          `${JSON.stringify(name)}: [\n${parts.map((part) => JSON.stringify(part)).join(',\n')}\n]`
      );
      writeFileSync(LOOKS, `{\n${scenes.join(',\n')}\n}\n`);
    });
});
