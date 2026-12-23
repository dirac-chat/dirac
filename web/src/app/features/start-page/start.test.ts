import assert from 'node:assert/strict';
import test from 'node:test';
import type { EventBody, EventSummary, RoomSummary, Unread } from '../../../backend/protocol.gen';
import { noUnread, roomSummary, textBody } from '../../../../tests/support/fixtures';
import { hiddenText } from './hiddenText';
import { lastMessage } from './lastMessage';
import { groupsOf, keptOrder, orderOf } from './order';

const ME = '@mika:harbor.example';
const FINN = '@finn:harbor.example';

const event = (body: EventBody, more: Partial<EventSummary> = {}): EventSummary => ({
  sender: FINN,
  ts: 1,
  body,
  local: false,
  failed: false,
  ...more,
});
const line = (
  body: EventBody,
  more: Partial<EventSummary> = {},
  room: Partial<RoomSummary> = {},
  blocked: string[] = []
) =>
  lastMessage(
    { isDirect: false, directTargets: [], latest: event(body, more), ...room },
    ME,
    blocked,
    () => 'Finn'
  );
const message = (content: Record<string, unknown>): EventBody => ({
  t: 'message',
  eventType: 'm.room.message',
  content: content as never,
});
const formatted = (body: string, html: string) =>
  message({
    msgtype: 'm.text',
    body,
    format: 'org.matrix.custom.html',
    formatted_body: html,
  });

test('a line says who wrote, but in a chat with one person', () => {
  const direct = { isDirect: true, directTargets: [FINN] };
  assert.equal(line(textBody('See you\nSaturday!')), 'Finn: See you Saturday!');
  assert.equal(line(textBody('Hi'), {}, direct), 'Hi');
  assert.equal(line(textBody('Hi'), { sender: ME }, direct), 'You: Hi');
  assert.equal(line(textBody('Hi'), { sender: ME, local: true }), 'You: Hi');
  assert.equal(line(textBody('Hi'), { sender: ME, failed: true }), 'Not sent: Hi');
  const group = { isDirect: true, directTargets: [FINN, '@iris:harbor.example'] };
  assert.equal(line(textBody('Hi'), {}, group), 'Finn: Hi');
});

test('other kinds are named as in a notification', () => {
  const kind = (content: Record<string, unknown>) => line(message({ body: 'x.png', ...content }));
  assert.equal(kind({ msgtype: 'm.image' }), 'Finn: Sent an image');
  assert.equal(kind({ msgtype: 'm.video' }), 'Finn: Sent a video');
  assert.equal(kind({ msgtype: 'm.file' }), 'Finn: Sent a file');
  assert.equal(kind({ msgtype: 'm.audio' }), 'Finn: Sent an audio file');
  assert.equal(
    kind({ msgtype: 'm.audio', 'org.matrix.msc3245.voice': {} }),
    'Finn: Sent a voice message'
  );
  assert.equal(kind({ msgtype: 'm.location' }), 'Finn: Shared a location');
  assert.equal(kind({ msgtype: 'm.emote', body: 'waves' }), 'Finn: * waves');
  assert.equal(kind({ msgtype: 'm.text', body: '  ' }), 'Finn: New message');
  assert.equal(
    line({ t: 'sticker', eventType: 'm.sticker', content: { body: 'cat' } }),
    'Finn: Sent a sticker'
  );
  const poll = (content: Record<string, unknown>, eventType = 'm.poll.start') =>
    line({ t: 'other', eventType, content: content as never });
  assert.equal(
    poll(
      { 'org.matrix.msc3381.poll.start': { question: { 'org.matrix.msc1767.text': 'Tea?' } } },
      'org.matrix.msc3381.poll.start'
    ),
    'Finn: Poll: Tea?'
  );
  assert.equal(
    poll({ 'm.poll': { question: { 'm.text': [{ body: 'Tea?' }] } } }),
    'Finn: Poll: Tea?'
  );
  assert.equal(poll({}), 'Finn: Started a poll');
});

test('a reply without its quote, an edit with its new words', () => {
  assert.equal(line(textBody('> <@bo:x> where?\n> there\n\nOn my way')), 'Finn: On my way');
  assert.equal(line(textBody('> only a quote')), 'Finn: > only a quote');
  assert.equal(
    line(
      message({
        msgtype: 'm.text',
        body: '* fixed',
        'm.new_content': { msgtype: 'm.text', body: 'fixed' },
      })
    ),
    'Finn: fixed'
  );
});

test('what is hidden is never readable', () => {
  const cases: [string, string][] = [
    ['The end: <span data-md="||" data-mx-spoiler>it is a sled</span> wow', 'The end: Spoiler wow'],
    ['<span data-mx-spoiler>it </span><b><span data-mx-spoiler>is</span></b>', 'Spoiler'],
    ['<span data-mx-spoiler="why"><span>it</span> is</span>, sorry', 'Spoiler, sorry'],
    [
      '<p>a: <SPAN DATA-MX-SPOILER>it</SPAN></p><p>b: <span data-mx-spoiler>is',
      'a: Spoiler\nb: Spoiler',
    ],
    [
      '<mx-reply>it <span data-mx-spoiler>is</span></mx-reply>1 &lt; 2 &amp;#33; &#x41;',
      '1 < 2 &#33; A',
    ],
    ['<span title="data-mx-spoiler">shown</span> <span data-mx-spoiler>it</span>', 'shown Spoiler'],
    ['<span data-mx-spoiler title="broken>it is a sled</span>', 'Spoiler'],
  ];
  cases.forEach(([html, shown]) => assert.equal(hiddenText(html), shown, html));
  assert.equal(
    line(formatted('it is a sled', '<span data-mx-spoiler>it is a sled</span>')),
    'Finn: Spoiler'
  );
  assert.equal(line(formatted('**No** spoiler', '<b>No</b> spoiler')), 'Finn: **No** spoiler');
});

test('a message the timeline warns about says nothing of itself', () => {
  assert.equal(line(textBody('Pay me'), { shield: 'unsigned' }), 'Finn: New message');
  assert.equal(line(textBody('Hi'), { shield: 'none' }), 'Finn: Hi');
  // An older backend does not tell.
  assert.equal(line(textBody('Hi'), { shield: undefined }), 'Finn: Hi');
});

test('nothing for what is gone, cannot be read, is no message, or is from someone blocked', () => {
  const none: EventBody[] = [
    { t: 'redacted' },
    { t: 'utd', cause: 'unknown' },
    { t: 'membership', userId: FINN, change: 'join', content: {} },
    { t: 'callInvite' },
    { t: 'other', eventType: 'm.call.invite', content: {} },
  ];
  none.forEach((body) => assert.equal(line(body), undefined, body.t));
  assert.equal(line(textBody('Hi'), {}, {}, [FINN]), undefined);
  assert.equal(line(textBody('Hi'), {}, { latest: undefined }), undefined);
});

const unread = (fields: Partial<Unread> = {}): Unread => ({ ...noUnread(), dot: true, ...fields });
const rooms = (...list: [string, number, Partial<RoomSummary>?][]) =>
  list.map(([roomId, recencyTs, fields]) =>
    roomSummary({ roomId, name: roomId, recencyTs, ...fields })
  );
const shown = (groups: ReturnType<typeof groupsOf>) => [
  groups.unread.map(({ roomId }) => roomId).join(''),
  groups.lately.map(({ roomId }) => roomId).join(''),
];

test('unread with mentions first, then the six active last; none in both', () => {
  const all = rooms(
    ['a', 1, { unread: unread({ mentions: 1 }) }],
    ['b', 9, { unread: unread() }],
    ['c', 5, { unread: unread() }],
    ['d', 20, { unread: unread({ muted: true }) }],
    ['s', 30, { isSpace: true, unread: unread() }],
    ['i', 31, { membership: 'invited' }],
    ...(['e', 'f', 'g', 'h', 'j', 'k'].map((id, at) => [id, 19 - at]) as [string, number][])
  );
  assert.deepEqual(shown(groupsOf(orderOf(all), all)), ['abc', 'defghj']);
});

test('while one looks no row moves; what did not show comes to the end of the unread', () => {
  const before = rooms(
    ['a', 9, { unread: unread() }],
    ...(['b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id, at) => [id, 8 - at]) as [string, number][])
  );
  const order = orderOf(before);
  assert.equal(keptOrder(order, before), order, 'nothing new, the same order');
  const put = (id: string, fields: Partial<RoomSummary>) => (room: RoomSummary) =>
    room.roomId === id ? { ...room, ...fields } : room;

  // One that shows changes in place, also when it is read or gets a mention.
  const news = before
    .map(put('d', { recencyTs: 50, unread: unread({ mentions: 1 }) }))
    .map(put('a', { unread: noUnread() }));
  assert.deepEqual(shown(groupsOf(keptOrder(order, news), news)), ['a', 'bcdefg']);

  // One that did not show, and one joined since.
  const more = [
    ...news.map(put('h', { recencyTs: 60, unread: unread() })),
    ...rooms(['n', 70, { unread: unread({ mentions: 2 }) }], ['o', 71]),
  ];
  const kept = keptOrder(order, more);
  assert.deepEqual(shown(groupsOf(kept, more)), ['ahn', 'bcdefg']);
  assert.equal(keptOrder(kept, more), kept);

  // One that is left goes, and the next takes its place.
  const left = more.filter(({ roomId }) => roomId !== 'c');
  assert.deepEqual(shown(groupsOf(keptOrder(kept, left), left)), ['ahn', 'bdefgo']);
});
