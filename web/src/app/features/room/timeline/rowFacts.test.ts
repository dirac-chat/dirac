import assert from 'node:assert/strict';
import test from 'node:test';
import type { EventBody, EventItem, JsonValue } from '../../../../backend/protocol.gen';
import type { TimelineRowContext, TimelineRowProps } from './rowContext';
import {
  earlierTexts,
  eventTypeOf,
  fieldsOf,
  isSameRow,
  msgTypeOf,
  stateKeyOf,
  textToKeep,
} from './rowFacts';

const event = (body: EventBody, fields: Partial<EventItem> = {}): EventItem => ({
  id: 'item',
  eventId: '$event',
  sender: '@ada:test',
  senderNameAmbiguous: false,
  ts: 0,
  isOwn: false,
  editable: false,
  edited: false,
  previousContents: [],
  canReply: true,
  highlighted: false,
  body,
  reactions: [],
  receipts: [],
  ...fields,
});
const said = (body: string): JsonValue => ({ msgtype: 'm.text', body });
const message = (content: JsonValue, fields: Partial<EventItem> = {}, type = 'm.room.message') =>
  event({ t: 'message', eventType: type, content }, fields);
const edited = (now: string, ...before: JsonValue[]) =>
  message(said(now), { edited: true, previousContents: before });

test('the earlier texts of a message: the oldest first, each once, and not that of now', () => {
  assert.deepEqual(earlierTexts(message(said('eight'))), []);
  assert.deepEqual(
    earlierTexts(edited('eight', said('six'), said('seven'), said('six'), said('eight'))),
    ['six', 'seven']
  );
  // An empty text was a text; what has none tells nothing.
  assert.deepEqual(earlierTexts(edited('eight', said(''), {}, null, { body: 6 })), ['']);
});

test('a message without a text now has no earlier ones', () => {
  assert.deepEqual(earlierTexts(message({}, { previousContents: [said('six')] })), []);
});

test('only an ordinary message has earlier texts', () => {
  const previousContents = [said('six')];
  assert.deepEqual(earlierTexts(message(said('now'), { previousContents }, 'org.example')), []);
  assert.deepEqual(earlierTexts(event({ t: 'redacted' }, { previousContents })), []);
});

test('a message is kept as it was sent', () => {
  assert.deepEqual(textToKeep(message(said('six'))), { body: 'six', msgtype: 'm.text' });
  assert.deepEqual(textToKeep(edited('eight', said('six'), said('seven'))), {
    body: 'six',
    msgtype: 'm.text',
  });
  // Without words there is still its kind.
  assert.deepEqual(textToKeep(message({ msgtype: 'm.image' })), {
    body: '',
    msgtype: 'm.image',
  });
});

test('what a spoiler hides is not kept, nor told of an earlier text', () => {
  const hiding = (spoiler: string): JsonValue => ({
    msgtype: 'm.text',
    body: 'The code is 1234',
    format: 'org.matrix.custom.html',
    formatted_body: `The code is <span ${spoiler}>1234</span>`,
  });
  const [plain, named] = ['data-mx-spoiler', 'data-mx-spoiler="film"'].map(hiding);
  assert.equal(textToKeep(message(plain))?.body, 'The code is [Spoiler]');
  assert.equal(textToKeep(message(named))?.body, 'The code is [Spoiler: film]');
  assert.equal(textToKeep(edited('Gone', plain))?.body, 'The code is [Spoiler]');
  assert.deepEqual(earlierTexts(edited('Gone', named)), ['The code is [Spoiler: film]']);
});

test('nothing is kept of what is not sent, was edited from an unknown text, or is no message', () => {
  assert.equal(textToKeep(message(said('six'), { eventId: undefined })), undefined);
  assert.equal(textToKeep(edited('eight')), undefined);
  assert.equal(textToKeep(event({ t: 'redacted' })), undefined);
});

test('a content that is no object has no fields', () => {
  assert.deepEqual([null, 'text', 3, ['a'], undefined].map(fieldsOf), [{}, {}, {}, {}, {}]);
  assert.equal(msgTypeOf(said('six')), 'm.text');
  assert.equal(msgTypeOf({ msgtype: 3 }), '');
});

test('each event has a type, and those about the state of a room their key', () => {
  const change = { t: 'membership', userId: '@bram:test', change: 'joined', content: {} } as const;
  const topic = { t: 'state', eventType: 'm.room.topic', stateKey: '', content: {} } as const;
  assert.deepEqual([eventTypeOf(change), stateKeyOf(change)], ['m.room.member', '@bram:test']);
  assert.deepEqual([eventTypeOf(topic), stateKeyOf(topic)], ['m.room.topic', '']);
  assert.equal(eventTypeOf({ t: 'profile', userId: '@bram:test' }), 'm.room.member');
  assert.equal(eventTypeOf({ t: 'callInvite' }), 'm.call.invite');
  assert.equal(eventTypeOf({ t: 'rtcNotification', declinedBy: [] }), 'm.rtc.notification');
  assert.equal(stateKeyOf({ t: 'callInvite' }), undefined);
  assert.equal(eventTypeOf({ t: 'redacted' }), 'redacted');
});

test('a row is another one once anything in it is, a group by its members', () => {
  const [one, two] = [message(said('one')), message(said('two'))];
  const row: TimelineRowProps = {
    item: one,
    images: [one, two],
    collapse: false,
    highlight: false,
    edit: false,
    hiddenContentVisible: false,
    ctx: {} as TimelineRowContext,
  };
  assert.ok(isSameRow(row, { ...row, images: [one, two] }));
  const others: Partial<TimelineRowProps>[] = [
    { item: two },
    { poll: two },
    { images: undefined },
    { images: [one] },
    { images: [two, one] },
    { highlightId: 'item' },
    { collapse: true },
    { highlight: true },
    { edit: true },
    { hiddenContentVisible: true },
    { ctx: {} as TimelineRowContext },
  ];
  others.forEach((other) => {
    assert.ok(!isSameRow(row, { ...row, ...other }), Object.keys(other).join());
    assert.ok(!isSameRow({ ...row, ...other }, row), Object.keys(other).join());
  });
});
