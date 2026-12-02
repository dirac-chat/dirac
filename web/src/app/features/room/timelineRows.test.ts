import assert from 'node:assert/strict';
import test from 'node:test';
import { EventBody, EventItem, TimelineItem } from '../../../backend/protocol.gen';
import { buildRows, reachedStart, readMarkerIndex, rowForEvent, sentContent } from './timelineRows';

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
