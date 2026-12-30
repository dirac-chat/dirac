import assert from 'node:assert/strict';
import test from 'node:test';
import { EventBody, EventItem, JsonValue, TimelineItem } from '../../../backend/protocol.gen';
import { newestEditable } from './message/messageEdit';
import { timelineImages } from './timelineImages';
import {
  ImageRole,
  buildRows,
  dividerAfter,
  dividerAtMarker,
  dividerKey,
  groupImages,
  openingDivider,
  owedDivider,
  sameDivider,
  reachedStart,
  readMarkerIndex,
  rowForEvent,
  sentContent,
} from './timelineRows';

const MINUTE = 60_000;
// Noon, so that a few minutes either way stay within one day everywhere.
const NOON = new Date(2026, 0, 15, 12, 0, 0).getTime();
const DAY = 24 * 60 * MINUTE;

const SHOW_ALL = { showHidden: false, hideMembershipEvents: false, hideNickAvatarEvents: false };

let nextId = 0;
const event = (
  sender: string,
  ts: number,
  body: EventBody = {
    t: 'message',
    eventType: 'm.room.message',
    content: { msgtype: 'm.text', body: 'hi' },
  }
): TimelineItem => {
  nextId += 1;
  const item: EventItem = {
    id: `item-${nextId}`,
    eventId: `$event-${nextId}`,
    sender,
    ts,
    isOwn: sender === '@me:test',
    editable: false,
    senderNameAmbiguous: false,
    edited: false,
    previousContents: [],
    canReply: true,
    highlighted: false,
    body,
    reactions: [],
    receipts: [],
  };
  return { kind: 'event', ...item };
};
const marker: TimelineItem = { kind: 'virtual', id: 'marker', v: { t: 'readMarker' } };
const start: TimelineItem = { kind: 'virtual', id: 'start', v: { t: 'timelineStart' } };

test('messages from one sender within two minutes share a block', () => {
  const rows = buildRows(
    [
      event('@a:test', NOON),
      event('@a:test', NOON + MINUTE),
      event('@a:test', NOON + 4 * MINUTE),
      event('@b:test', NOON + 4 * MINUTE),
    ],
    SHOW_ALL
  );
  assert.deepEqual(
    rows.map((row) => row.collapse),
    [false, true, false, false]
  );
});

test('a message does not join a block of another kind', () => {
  const sticker: EventBody = { t: 'sticker', eventType: 'm.sticker', content: {} };
  const joined: EventBody = { t: 'membership', userId: '@a:test', change: 'joined', content: {} };
  const rows = buildRows(
    [
      event('@a:test', NOON),
      event('@a:test', NOON + 1, sticker),
      event('@a:test', NOON + 2, joined),
      event('@a:test', NOON + 3),
    ],
    SHOW_ALL
  );
  assert.deepEqual(
    rows.map((row) => row.collapse),
    [false, false, false, false]
  );
});

test('a new day gets a date line and starts a new block', () => {
  const rows = buildRows(
    [event('@a:test', NOON), event('@a:test', NOON + DAY), event('@a:test', NOON + DAY + 1)],
    SHOW_ALL
  );
  assert.deepEqual(
    rows.map((row) => [row.dayDivider, row.collapse]),
    [
      [false, false],
      [true, false],
      [false, true],
    ]
  );
});

test('the new messages line goes above the first message of someone else after the marker', () => {
  const rows = buildRows(
    [
      event('@a:test', NOON),
      marker,
      event('@me:test', NOON + 1),
      event('@a:test', NOON + 2),
      event('@a:test', NOON + 3),
    ],
    SHOW_ALL
  );
  assert.deepEqual(
    rows.map((row) => row.newDivider),
    [false, false, true, false]
  );
  // The line breaks the block it lands in.
  assert.equal(rows[2].collapse, false);
  assert.equal(rows[3].collapse, true);
});

test('a marker with nothing shown above it separates nothing', () => {
  const rows = buildRows([start, marker, event('@a:test', NOON)], SHOW_ALL);
  assert.deepEqual(
    rows.map((row) => row.newDivider),
    [false]
  );
});

test('the settings decide which events have a row', () => {
  const joined: EventBody = { t: 'membership', userId: '@a:test', change: 'joined', content: {} };
  const renamed: EventBody = { t: 'profile', userId: '@a:test', displayName: { new: 'A' } };
  const topic: EventBody = { t: 'state', eventType: 'm.room.topic', stateKey: '', content: {} };
  const acl: EventBody = { t: 'state', eventType: 'm.room.server_acl', stateKey: '', content: {} };
  const redacted: EventBody = { t: 'redacted' };
  const items = [joined, renamed, topic, acl, redacted].map((body, index) =>
    event('@a:test', NOON + index, body)
  );
  const kinds = (options: typeof SHOW_ALL) =>
    buildRows(items, options).map((row) =>
      'eventType' in row.item.body ? row.item.body.eventType : row.item.body.t
    );

  assert.deepEqual(kinds(SHOW_ALL), ['membership', 'profile', 'm.room.topic']);
  assert.deepEqual(kinds({ ...SHOW_ALL, hideMembershipEvents: true }), ['profile', 'm.room.topic']);
  assert.deepEqual(kinds({ ...SHOW_ALL, hideNickAvatarEvents: true }), [
    'membership',
    'm.room.topic',
  ]);
  assert.deepEqual(kinds({ ...SHOW_ALL, showHidden: true }), [
    'membership',
    'profile',
    'm.room.topic',
    'm.room.server_acl',
    'redacted',
  ]);
});

test('the start of the room and the read marker are found among the items', () => {
  const items = [start, event('@a:test', NOON), marker, event('@a:test', NOON + 1)];
  assert.equal(reachedStart(items), true);
  assert.equal(reachedStart(items.slice(1)), false);
  assert.equal(readMarkerIndex(items), 2);
  assert.equal(readMarkerIndex(items.slice(0, 2)), -1);
});

test('the line of a visit stays where it was taken while the read marker moves', () => {
  const read = event('@a:test', NOON);
  const first = event('@a:test', NOON + 1);
  const second = event('@a:test', NOON + 2);
  const opening = dividerAtMarker([read, marker, first, second]);
  assert.deepEqual(opening, { beforeId: dividerKey(first), untilId: dividerKey(second) });
  const lineAbove = (items: TimelineItem[]) =>
    buildRows(items, { ...SHOW_ALL, divider: opening })
      .filter((row) => row.newDivider)
      .map((row) => row.item.id);
  // Read to the end, a message comes: the marker goes before it, the line
  // stays above the first unread message of the visit.
  const third = event('@b:test', NOON + 3);
  assert.deepEqual(lineAbove([read, first, second, marker, third]), [first.id]);
  // Without a line, no marker draws one.
  assert.deepEqual(
    buildRows([read, first, marker, third], { ...SHOW_ALL, divider: null }).filter(
      (row) => row.newDivider
    ),
    []
  );
  // Left out, the line follows the marker.
  assert.deepEqual(
    buildRows([read, first, marker, third], SHOW_ALL)
      .filter((row) => row.newDivider)
      .map((row) => row.item.id),
    [third.id]
  );
});

test('a line taken before only own messages never lands on a later message', () => {
  const read = event('@a:test', NOON);
  const own = event('@me:test', NOON + 1);
  const opening = dividerAtMarker([read, marker, own]);
  const later = event('@a:test', NOON + 2);
  assert.deepEqual(
    buildRows([read, own, marker, later], { ...SHOW_ALL, divider: opening }).filter(
      (row) => row.newDivider
    ),
    []
  );
  assert.equal(dividerAtMarker([read, own]), null);
  assert.equal(dividerAtMarker([read, marker]), null);
  // A marker at the top of what is loaded may still move.
  assert.equal(dividerAtMarker([start, marker, own]), null);
});

test('the line keeps its place in a timeline made again, by event', () => {
  const read = event('@a:test', NOON);
  const first = event('@a:test', NOON + 1);
  const second = event('@a:test', NOON + 2);
  const opening = dividerAtMarker([read, marker, first, second]);
  // The same events in a new timeline (hidden events shown): new item ids.
  const again = (item: TimelineItem): TimelineItem => ({ ...item, id: `again-${item.id}` });
  const rows = buildRows([again(read), again(first), again(second), marker], {
    ...SHOW_ALL,
    divider: opening,
  });
  assert.deepEqual(
    rows.filter((row) => row.newDivider).map((row) => row.item.id),
    [`again-${first.id}`]
  );
});

test("the line goes after the account's read marker, wherever the marker item was left", () => {
  const read = event('@a:test', NOON);
  const first = event('@a:test', NOON + 1);
  const newest = event('@a:test', NOON + 2);
  const readId = (read.kind === 'event' && read.eventId) || '';
  // The marker item left above the newest when older events were filled in.
  assert.deepEqual(dividerAfter([read, first, marker, newest], readId), {
    beforeId: dividerKey(first),
    untilId: dividerKey(newest),
  });
  assert.equal(dividerAfter([first, newest], readId), undefined);
  assert.equal(dividerAfter([first, read], readId), null);
});

test('a room that opens read has no line, whatever its read marker says', () => {
  const read = event('@a:test', NOON);
  const later = event('@a:test', NOON + 1);
  const readId = (read.kind === 'event' && read.eventId) || '';
  // A marker left behind on a homeserver that keeps an older one.
  assert.equal(openingDivider([read, marker, later], false, readId), null);
  assert.deepEqual(openingDivider([read, marker, later], true, readId), {
    beforeId: dividerKey(later),
    untilId: dividerKey(later),
  });
  assert.equal(openingDivider([], true, readId), undefined);
});

test('a provisional receipt cannot decide where a visit opens', () => {
  const items = Array.from({ length: 36 }, (_, i) => event('@a:test', NOON + i));
  const id = (i: number) => {
    const item = items[i];
    assert.ok(item.kind === 'event');
    return item.eventId;
  };
  assert.equal(openingDivider(items, true, id(34), true), undefined);
  assert.deepEqual(openingDivider(items, true, id(1), false), {
    beforeId: dividerKey(items[2]),
    untilId: dividerKey(items[35]),
  });
});

test('a line is the same line when it stands above the same event', () => {
  const line = { beforeId: '$first', untilId: '$last' };
  assert.equal(sameDivider(line, { ...line }), true);
  assert.equal(sameDivider(line, { beforeId: '$later' }), false);
  assert.equal(sameDivider(null, { beforeId: '$later' }), false);
  assert.equal(sameDivider({ untilId: '$last' }, { untilId: '$last' }), false);
  assert.equal(sameDivider(null, null), true);
});

test('a visit opened on a provisional count gets the line it owed, no lower', () => {
  const read = event('@a:test', NOON);
  const first = event('@a:test', NOON + 1);
  const opened = event('@a:test', NOON + 2);
  const later = event('@b:test', NOON + 3);
  const readId = (read.kind === 'event' && read.eventId) || '';
  const items = [read, first, opened, later];
  assert.deepEqual(owedDivider(items, true, readId, dividerKey(opened)), {
    beforeId: dividerKey(first),
    untilId: dividerKey(opened),
  });
  // Read through what the room held at its opening: a later message gets none.
  const readOpened = (opened.kind === 'event' && opened.eventId) || '';
  assert.equal(owedDivider(items, true, readOpened, dividerKey(opened)), null);
  // The count says read: no line.
  assert.equal(owedDivider(items, false, readId, dividerKey(opened)), null);
  // The read marker not loaded yet: the line waits for it.
  assert.deepEqual(owedDivider([first, opened], true, readId, dividerKey(opened)), {
    untilId: dividerKey(opened),
    readId,
  });
});

test('a line waiting for a marker further back goes no lower than where it was taken', () => {
  const older = event('@a:test', NOON);
  const first = event('@a:test', NOON + 1);
  const newest = event('@a:test', NOON + 2);
  const later = event('@b:test', NOON + 3);
  const waiting = { untilId: newest.id };
  const lineAbove = (items: TimelineItem[]) =>
    buildRows(items, { ...SHOW_ALL, divider: waiting })
      .filter((row) => row.newDivider)
      .map((row) => row.item.id);
  assert.deepEqual(lineAbove([older, marker, first, newest]), [first.id]);
  assert.deepEqual(lineAbove([older, first, newest, marker, later]), []);
});

test('an event that is not shown opens on the first row after it', () => {
  const created: EventBody = { t: 'state', eventType: 'm.room.create', stateKey: '', content: {} };
  const create = event('@a:test', NOON, created);
  const first = event('@a:test', NOON + 1);
  const second = event('@a:test', NOON + 2);
  const items = [start, create, first, second];
  const rows = buildRows(items, SHOW_ALL);
  assert.equal(rows.length, 2);
  const eventId = (item: TimelineItem) => (item.kind === 'event' ? item.eventId ?? '' : '');

  assert.deepEqual(rowForEvent(items, rows, eventId(second)), { row: rows[1], exact: true });
  assert.deepEqual(rowForEvent(items, rows, eventId(create)), { row: rows[0], exact: false });
  assert.equal(rowForEvent(items, rows, '$elsewhere'), undefined);

  // With nothing shown after it, the last row before it.
  const hidden = event('@a:test', NOON + 3, created);
  const later = [...items, hidden];
  assert.deepEqual(rowForEvent(later, buildRows(later, SHOW_ALL), eventId(hidden)), {
    row: rows[1],
    exact: false,
  });
});

test('a deleted message keeps its row when its text was kept', () => {
  const deleted: EventBody = { t: 'redacted' };
  const kept = event('@a:test', NOON, deleted);
  const forgotten = event('@a:test', NOON + 1, { t: 'redacted', reason: 'spam' });
  const keptId = kept.kind === 'event' ? kept.eventId : undefined;
  const rows = buildRows([kept, forgotten], {
    ...SHOW_ALL,
    keptDeleted: (eventId) => eventId === keptId,
  });
  assert.deepEqual(
    rows.map((row) => row.item.eventId),
    [keptId]
  );
  // Without a kept text, a deleted message shows only with hidden events.
  assert.equal(buildRows([kept, forgotten], SHOW_ALL).length, 0);
  assert.equal(buildRows([kept, forgotten], { ...SHOW_ALL, showHidden: true }).length, 2);
});

test('a message is kept as it was sent, never as an edit made later', () => {
  const sent = { msgtype: 'm.text', body: 'version one' };
  const latest = { msgtype: 'm.text', body: 'version three' };
  const item = (fields: Partial<EventItem>): EventItem => {
    const made = event('@friend:test', 1) as EventItem & { kind: 'event' };
    return {
      ...made,
      body: { t: 'message', eventType: 'm.room.message', content: latest },
      ...fields,
    };
  };
  assert.deepEqual(sentContent(item({})), latest);
  assert.deepEqual(sentContent(item({ edited: true, previousContents: [sent] })), sent);
  // Edited, but what it said first is not known yet: nothing to keep.
  assert.equal(sentContent(item({ edited: true })), undefined);
  assert.equal(sentContent(item({ body: { t: 'redacted' } })), undefined);
});

test('the end of a poll shows once, with the poll, when it is the end that counts', () => {
  const pollBody = (endedBy?: string, endEventId?: string): EventBody => ({
    t: 'poll',
    eventType: 'org.matrix.msc3381.poll.start',
    content: {},
    poll: {
      question: 'Where to?',
      kind: 'disclosed',
      maxSelections: 1,
      answers: [],
      votes: [],
      voterCount: 0,
      ownAnswers: [],
      unreadable: 0,
      incomplete: false,
      editable: false,
      ...(endedBy ? { endTs: NOON + 3 * MINUTE, endedBy } : {}),
      ...(endEventId ? { endEventId } : {}),
      hasBeenEdited: false,
    },
  });
  const endOf = (pollEventId: string): EventBody => ({
    t: 'pollEnd',
    eventType: 'org.matrix.msc3381.poll.end',
    content: {},
    pollEventId,
  });
  const started = event('@me:test', NOON, pollBody());
  const pollId = (started as EventItem).eventId as string;
  const counted = event('@me:test', NOON + 3 * MINUTE, endOf(pollId));
  const poll = { ...started, body: pollBody('@me:test', (counted as EventItem).eventId) };
  const rows = buildRows(
    [
      poll,
      // Someone who may not end it, before the end that counts.
      event('@b:test', NOON + MINUTE, endOf(pollId)),
      counted,
      // A second end by the same sender.
      event('@me:test', NOON + 4 * MINUTE, endOf(pollId)),
      // The end of a poll that is not loaded.
      event('@me:test', NOON + 5 * MINUTE, endOf('$elsewhere')),
    ],
    SHOW_ALL
  );
  assert.deepEqual(
    rows.map((row) => [row.item.body.t, row.item.sender, row.poll?.eventId]),
    [
      ['poll', '@me:test', undefined],
      ['pollEnd', '@me:test', pollId],
    ]
  );

  // An open poll shows no end at all.
  const open = event('@me:test', NOON, pollBody());
  const openId = (open as EventItem).eventId as string;
  assert.deepEqual(
    buildRows([open, event('@b:test', NOON + MINUTE, endOf(openId))], SHOW_ALL).map(
      (row) => row.item.body.t
    ),
    ['poll']
  );
});

test('an end of ours that failed to send shows, also when another end counts', () => {
  const pollId = '$lunch';
  const counted = event('@b:test', NOON + MINUTE, {
    t: 'pollEnd',
    eventType: 'org.matrix.msc3381.poll.end',
    content: {},
    pollEventId: pollId,
  });
  const poll: TimelineItem = {
    ...event('@b:test', NOON, {
      t: 'poll',
      eventType: 'org.matrix.msc3381.poll.start',
      content: {},
      poll: {
        question: 'Lunch?',
        kind: 'disclosed',
        maxSelections: 1,
        answers: [],
        votes: [],
        voterCount: 0,
        ownAnswers: [],
        unreadable: 0,
        incomplete: false,
        editable: false,
        endTs: NOON + MINUTE,
        endedBy: '@b:test',
        endEventId: (counted as EventItem).eventId,
        hasBeenEdited: false,
      },
    }),
    eventId: pollId,
  } as TimelineItem;
  const ours = event('@me:test', NOON + 2 * MINUTE, {
    t: 'pollEnd',
    eventType: 'org.matrix.msc3381.poll.end',
    content: {},
    pollEventId: pollId,
  }) as EventItem;
  const failed = {
    ...ours,
    eventId: undefined,
    txnId: 'txn-end',
    sendState: { t: 'failed', reason: { t: 'other' }, error: 'refused' },
  } as TimelineItem;
  assert.deepEqual(
    buildRows([poll, counted, failed], SHOW_ALL).map((row) => [row.item.id, !!row.poll]),
    [
      [poll.id, false],
      [counted.id, true],
      [failed.id, false],
    ]
  );
  // While it is still being sent, it shows nothing.
  const sending = { ...failed, sendState: { t: 'pending', since: NOON } } as TimelineItem;
  assert.deepEqual(
    buildRows([poll, counted, sending], SHOW_ALL).map((row) => row.item.id),
    [poll.id, counted.id]
  );
});

test('an end of ours still being sent shows while its poll is open, without the results', () => {
  const pollId = '$ballot';
  // A poll whose votes are undisclosed stays open until the homeserver has
  // the end.
  const poll = {
    ...event('@me:test', NOON, {
      t: 'poll',
      eventType: 'org.matrix.msc3381.poll.start',
      content: {},
      poll: {
        question: 'Where?',
        kind: 'undisclosed',
        maxSelections: 1,
        answers: [],
        votes: [],
        voterCount: 0,
        ownAnswers: [],
        unreadable: 0,
        incomplete: false,
        editable: false,
        hasBeenEdited: false,
      },
    }),
    eventId: pollId,
  } as TimelineItem;
  const sending = {
    ...event('@me:test', NOON + MINUTE, {
      t: 'pollEnd',
      eventType: 'org.matrix.msc3381.poll.end',
      content: {},
      pollEventId: pollId,
    }),
    eventId: undefined,
    txnId: 'txn-end',
    sendState: { t: 'pending', since: NOON },
  } as TimelineItem;
  assert.deepEqual(
    buildRows([poll, sending], SHOW_ALL).map((row) => [row.item.id, !!row.poll]),
    [
      [poll.id, false],
      [sending.id, false],
    ]
  );
});

test('the end of a poll shows on the very end that counts, after the poll', () => {
  const pollBody = (endedBy: string, endEventId?: string): EventBody => ({
    t: 'poll',
    eventType: 'org.matrix.msc3381.poll.start',
    content: {},
    poll: {
      question: 'Where to?',
      kind: 'disclosed',
      maxSelections: 1,
      answers: [],
      votes: [],
      voterCount: 0,
      ownAnswers: [],
      unreadable: 0,
      incomplete: false,
      editable: false,
      endTs: NOON + 3 * MINUTE,
      endedBy,
      ...(endEventId ? { endEventId } : {}),
      hasBeenEdited: false,
    },
  });
  const endOf = (pollEventId: string): EventBody => ({
    t: 'pollEnd',
    eventType: 'org.matrix.msc3381.poll.end',
    content: {},
    pollEventId,
  });
  const cards = (items: TimelineItem[]) =>
    buildRows(items, SHOW_ALL)
      .filter((row) => row.poll)
      .map((row) => row.item.id);

  // Two ends by whoever ended it: the card goes on the one that counts,
  // even when the other comes first in the timeline.
  const started = event('@me:test', NOON, pollBody('@me:test'));
  const pollId = (started as EventItem).eventId as string;
  const first = event('@me:test', NOON + 4 * MINUTE, endOf(pollId));
  const counted = event('@me:test', NOON + 3 * MINUTE, endOf(pollId));
  const poll = { ...started, body: pollBody('@me:test', (counted as EventItem).eventId) };
  assert.deepEqual(cards([poll, first, counted]), [counted.id]);

  // An end placed before its poll shows nothing.
  assert.deepEqual(cards([counted, poll]), []);

  // Our own end the homeserver has not acknowledged has no event ID yet.
  const unsent = { ...event('@me:test', NOON + 3 * MINUTE, endOf(pollId)), eventId: undefined };
  assert.deepEqual(cards([started, first, unsent]), [unsent.id]);

  // While it is sent, the poll and the end's row learn its ID at different
  // moments; the card stays on it meanwhile, whichever learns it first.
  const sending = { ...unsent, txnId: 'txn-end' };
  const known = { ...started, body: pollBody('@me:test', '$end-sent') };
  assert.deepEqual(cards([known, first, sending]), [sending.id]);
  const sent = { ...sending, eventId: '$end-sent' };
  assert.deepEqual(cards([started, first, sent]), [sent.id]);
  assert.deepEqual(cards([known, first, sent]), [sent.id]);
  // Once a row has the ID that counts, only that row.
  assert.deepEqual(cards([poll, first, counted, sending]), [counted.id]);
});

const picture = (body = 'pic.png', extra: Record<string, unknown> = {}): EventBody => ({
  t: 'message',
  eventType: 'm.room.message',
  content: { msgtype: 'm.image', body, url: 'mxc://test/pic', ...extra },
});
const NO_ROLES = new Map<string, ImageRole>();
const groupsOf = (rows: ReturnType<typeof groupImages>['rows']) =>
  rows.map((row) => (row.images ? row.images.map((image) => image.id) : row.item.id));

test('pictures one sender sends a few minutes apart show as one group', () => {
  const items = [
    event('@a:test', NOON, picture()),
    event('@a:test', NOON + MINUTE, picture()),
    event('@a:test', NOON + 6 * MINUTE, picture()),
    event('@a:test', NOON + 11 * MINUTE, picture()),
    event('@b:test', NOON + 11 * MINUTE, picture()),
    event('@a:test', NOON + 12 * MINUTE, picture()),
    event('@a:test', NOON + 12 * MINUTE),
    event('@a:test', NOON + 13 * MINUTE, picture()),
  ];
  const ids = items.map((item) => item.id);
  const { rows, roles } = groupImages(buildRows(items, SHOW_ALL), {
    inThread: false,
    previousRoles: NO_ROLES,
  });
  assert.deepEqual(groupsOf(rows), [
    [ids[0], ids[1], ids[2], ids[3]],
    ids[4],
    ids[5],
    ids[6],
    ids[7],
  ]);
  assert.equal(roles.get(ids[0]), 'head');
  assert.equal(roles.get(ids[3]), 'member');
  assert.equal(roles.get(ids[4]), 'single');
  assert.equal(roles.has(ids[6]), false);
});

test('a picture in a group is found in the group', () => {
  const items = [
    event('@a:test', NOON, picture()),
    event('@a:test', NOON + MINUTE, picture()),
    event('@a:test', NOON + 2 * MINUTE, picture()),
  ];
  const { rows } = groupImages(buildRows(items, SHOW_ALL), {
    inThread: false,
    previousRoles: NO_ROLES,
  });
  assert.equal(rows.length, 1);
  const last = items[2];
  assert.ok(last.kind === 'event' && last.eventId);
  assert.deepEqual(rowForEvent(items, rows, last.eventId), { row: rows[0], exact: true });
});

test('a picture with a caption, a reply, an edit or a thread stays on its own', () => {
  const plain = () => event('@a:test', NOON, picture());
  const reply = event('@a:test', NOON, picture());
  if (reply.kind === 'event') reply.inReplyTo = { eventId: '$x' } as EventItem['inReplyTo'];
  const edited = event('@a:test', NOON, picture());
  if (edited.kind === 'event') edited.edited = true;
  const thread = event('@a:test', NOON, picture());
  if (thread.kind === 'event') {
    thread.threadSummary = { count: 1 } as unknown as EventItem['threadSummary'];
  }
  const items = [
    plain(),
    event('@a:test', NOON, picture('look at this', { filename: 'pic.png' })),
    plain(),
    reply,
    plain(),
    edited,
    plain(),
    thread,
    plain(),
  ];
  const { rows } = groupImages(buildRows(items, SHOW_ALL), {
    inThread: false,
    previousRoles: NO_ROLES,
  });
  assert.equal(rows.length, items.length);
  assert.ok(rows.every((row) => !row.images));
  // A file name equal to the body is no caption.
  const named = [
    event('@a:test', NOON, picture('pic.png', { filename: 'pic.png' })),
    event('@a:test', NOON, picture()),
  ];
  assert.equal(
    groupImages(buildRows(named, SHOW_ALL), { inThread: false, previousRoles: NO_ROLES }).rows
      .length,
    1
  );
});

test('a group does not cross a day or the new messages line', () => {
  const items = [
    event('@a:test', NOON + DAY - 12 * 60 * MINUTE - 2 * MINUTE, picture()),
    event('@a:test', NOON + DAY - 12 * 60 * MINUTE + MINUTE, picture()),
    event('@a:test', NOON + DAY, picture()),
    marker,
    event('@a:test', NOON + DAY + MINUTE, picture()),
  ];
  const { rows } = groupImages(buildRows(items, SHOW_ALL), {
    inThread: false,
    previousRoles: NO_ROLES,
  });
  assert.equal(rows.length, 4);
  assert.ok(rows.every((row) => !row.images));
});

test('a picture shown on its own or at the head of a group joins no older group', () => {
  const older = event('@a:test', NOON, picture());
  const head = event('@a:test', NOON + MINUTE, picture());
  const member = event('@a:test', NOON + 2 * MINUTE, picture());
  const first = groupImages(buildRows([head, member], SHOW_ALL), {
    inThread: false,
    previousRoles: NO_ROLES,
  });
  assert.deepEqual(groupsOf(first.rows), [[head.id, member.id]]);
  // An older picture loads above the group: it stays on its own.
  const second = groupImages(buildRows([older, head, member], SHOW_ALL), {
    inThread: false,
    previousRoles: first.roles,
  });
  assert.deepEqual(groupsOf(second.rows), [older.id, [head.id, member.id]]);
});

test('a picture joins its group while it is sent, and stays on its own while edited', () => {
  const sent = event('@a:test', NOON, picture());
  const sending = event('@a:test', NOON + MINUTE, picture());
  const failed = event('@a:test', NOON + 2 * MINUTE, picture());
  if (sending.kind === 'event') {
    sending.sendState = {
      t: 'pending',
      since: NOON,
      progress: { current: 1, total: 4 },
    } as EventItem['sendState'];
  }
  if (failed.kind === 'event') {
    failed.sendState = {
      t: 'failed',
      reason: { t: 'other' },
      error: 'offline',
    } as EventItem['sendState'];
  }
  const first = groupImages(buildRows([sent, sending, failed], SHOW_ALL), {
    inThread: false,
    previousRoles: NO_ROLES,
  });
  assert.deepEqual(groupsOf(first.rows), [[sent.id, sending.id, failed.id]]);
  // Once sent, the item keeps its id and its place.
  const arrived = { ...sending, sendState: undefined };
  const second = groupImages(buildRows([sent, arrived, failed], SHOW_ALL), {
    inThread: false,
    previousRoles: first.roles,
  });
  assert.deepEqual(groupsOf(second.rows), [[sent.id, sending.id, failed.id]]);
  const editing = groupImages(buildRows([sent, arrived], SHOW_ALL), {
    inThread: false,
    editId: sending.id,
    previousRoles: second.roles,
  });
  assert.deepEqual(groupsOf(editing.rows), [sent.id, sending.id]);
});

test('a removed picture ends its group, though the timeline leaves it out', () => {
  const first = event('@a:test', NOON, picture());
  const middle = event('@a:test', NOON + MINUTE, picture());
  const last = event('@a:test', NOON + 2 * MINUTE, picture());
  const group = groupImages(buildRows([first, middle, last], SHOW_ALL), {
    inThread: false,
    previousRoles: NO_ROLES,
  });
  assert.deepEqual(groupsOf(group.rows), [[first.id, middle.id, last.id]]);
  // The middle one is removed; with hidden events off it has no row.
  const removed = { ...middle, body: { t: 'redacted' } } as TimelineItem;
  const after = groupImages(buildRows([first, removed, last], SHOW_ALL), {
    inThread: false,
    previousRoles: NO_ROLES,
  });
  assert.deepEqual(groupsOf(after.rows), [first.id, last.id]);
  // With hidden events on, its row stands between the two.
  const shown = groupImages(buildRows([first, removed, last], { ...SHOW_ALL, showHidden: true }), {
    inThread: false,
    previousRoles: NO_ROLES,
  });
  assert.deepEqual(groupsOf(shown.rows), [first.id, removed.id, last.id]);
});

test('an ignored user ends a group, and their pictures form none', () => {
  const items = [
    event('@a:test', NOON, picture()),
    event('@ignored:test', NOON + MINUTE, picture()),
    event('@ignored:test', NOON + MINUTE, picture()),
    event('@a:test', NOON + 2 * MINUTE, picture()),
  ];
  const ids = items.map((item) => item.id);
  const { rows } = groupImages(buildRows(items, SHOW_ALL), {
    inThread: false,
    previousRoles: NO_ROLES,
    ignoredUsers: new Set(['@ignored:test']),
  });
  assert.deepEqual(groupsOf(rows), ids);
});

test('a gap goes above the next row shown, which neither continues nor groups across it', () => {
  const joined: EventBody = { t: 'membership', userId: '@a:test', change: 'joined', content: {} };
  const items = [
    event('@a:test', NOON, picture()),
    event('@a:test', NOON + 1, picture()),
    event('@a:test', NOON + 2, joined),
    event('@a:test', NOON + 3, picture()),
    event('@a:test', NOON + 4),
    event('@a:test', NOON + 5),
  ];
  // Missing messages before the membership change, which these settings
  // leave out, and before the last message.
  (items[2] as EventItem).gapBefore = true;
  (items[5] as EventItem).gapBefore = true;
  const hidden = { ...SHOW_ALL, hideMembershipEvents: true };
  const built = buildRows(items, hidden);
  assert.deepEqual(
    built.map((row) => [row.item.id, !!row.gapBefore, row.collapse]),
    [
      [items[0].id, false, false],
      [items[1].id, false, true],
      [items[3].id, true, false],
      [items[4].id, false, true],
      [items[5].id, true, false],
    ]
  );
  const { rows } = groupImages(built, { inThread: false, previousRoles: NO_ROLES });
  assert.deepEqual(groupsOf(rows), [
    [items[0].id, items[1].id],
    items[3].id,
    items[4].id,
    items[5].id,
  ]);
  assert.equal(rows[1].gapBefore, true);
});

test('a gap after the newest reply goes below the last row shown, above what is being sent', () => {
  const joined: EventBody = { t: 'membership', userId: '@a:test', change: 'joined', content: {} };
  const items = [
    event('@a:test', NOON, picture()),
    event('@a:test', NOON + 1, picture()),
    event('@a:test', NOON + 2, joined),
    event('@a:test', NOON + 3, picture()),
    event('@a:test', NOON + 4, picture()),
  ];
  // Replies may be missing after the membership change, which these settings
  // leave out; the pictures after it are still being sent.
  (items[2] as EventItem).gapAfter = true;
  const hidden = { ...SHOW_ALL, hideMembershipEvents: true };
  const built = buildRows(items, hidden);
  assert.deepEqual(
    built.map((row) => [row.item.id, !!row.gapBefore, !!row.gapAfter, row.collapse]),
    [
      [items[0].id, false, false, false],
      [items[1].id, false, true, true],
      [items[3].id, false, false, false],
      [items[4].id, false, false, true],
    ]
  );
  const { rows } = groupImages(built, { inThread: true, previousRoles: NO_ROLES });
  assert.deepEqual(groupsOf(rows), [
    [items[0].id, items[1].id],
    [items[3].id, items[4].id],
  ]);
  assert.deepEqual(
    rows.map((row) => !!row.gapAfter),
    [true, false]
  );
});

test('messages with unusual content have their rows, and the others theirs', () => {
  const contents: JsonValue[] = [
    null,
    [],
    ['m.image'],
    'words',
    7,
    true,
    {},
    { msgtype: null },
    { msgtype: 'm.image' },
    { msgtype: 'm.image', body: 5, filename: null, url: 7, file: 'a file', info: null },
    { msgtype: 'm.image', url: 'mxc://test/odd', file: null, info: { w: 'wide', mimetype: 3 } },
    { msgtype: 'm.image', url: 'mxc://test/odd', info: { thumbnail_info: 1, thumbnail_file: 2 } },
  ];
  contents.forEach((content) => {
    const odd: EventBody = { t: 'message', eventType: 'm.room.message', content };
    const mine = event('@me:test', NOON + MINUTE, odd);
    assert.ok(mine.kind === 'event');
    mine.editable = true;
    mine.previousContents = [content];
    const items = [
      event('@a:test', NOON, picture()),
      event('@a:test', NOON, odd),
      event('@a:test', NOON, { t: 'sticker', eventType: 'm.sticker', content }),
      event('@a:test', NOON, picture()),
      mine,
    ];
    const what = JSON.stringify(content);
    const { rows } = groupImages(buildRows(items, SHOW_ALL), {
      inThread: false,
      previousRoles: NO_ROLES,
    });
    assert.deepEqual(
      groupsOf(rows).flat(),
      items.map(({ id }) => id),
      what
    );
    timelineImages(items).forEach((image) =>
      Object.entries(image).forEach(([name, value]) => {
        const kind = /EncInfo$|^encInfo$/.test(name)
          ? 'object'
          : /size|width|height|sentAt/i.test(name)
          ? 'number'
          : name === 'markedAsSpoiler'
          ? 'boolean'
          : 'string';
        assert.ok(value === undefined || typeof value === kind, `${what}: ${name}`);
      })
    );
    assert.equal(newestEditable(items)?.id, mine.id, what);
    assert.equal(sentContent(mine), content);
  });
});
