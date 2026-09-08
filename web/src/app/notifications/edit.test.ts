import assert from 'node:assert/strict';
import test from 'node:test';
import { EventType, IContent, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import { getPreviousNotificationContent } from './edit';
import { getNotificationTraits } from './matrix';
import { classifyNotificationEvent } from './classifier';
import { getDefaultNotificationSettings } from './policy';

const message = (id: string, ts: number, content: IContent, sender = '@bob:test') =>
  new MatrixEvent({
    event_id: id,
    origin_server_ts: ts,
    type: EventType.RoomMessage,
    sender,
    content,
  });
const revision = (id: string, ts: number, body: string) =>
  message(id, ts, {
    'm.relates_to': { rel_type: RelationType.Replace, event_id: '$original' },
    'm.new_content': { msgtype: 'm.text', body },
    'm.mentions': {},
  });
const roomFor = (original: MatrixEvent | undefined, children: MatrixEvent[] = []) =>
  ({
    findEventById: () => original,
    getUnfilteredTimelineSet: () => ({
      relations: { getAllChildEventsForEvent: () => [...children] },
    }),
  } as unknown as Room);
const originalMessage = (body: string) => message('$original', 1, { msgtype: 'm.text', body });
const outcome = (room: Room, edit: MatrixEvent) =>
  classifyNotificationEvent(
    getDefaultNotificationSettings(),
    '!room:test',
    'dm',
    getNotificationTraits({
      content: edit.getContent(),
      previousContent: getPreviousNotificationContent(room, edit),
      keywords: ['cat', 'release'],
      keywordMatchMode: 'whole_word',
      isEdit: true,
      isRegularMessage: true,
    })
  );

test('new keywords alert once per introduction; retained matches and removals stay silent', () => {
  const original = originalMessage('education');
  const first = revision('$first', 2, 'cat');
  original.makeReplaced(first); // The SDK may apply the edit before delivery runs.
  assert.equal(outcome(roomFor(original, [first]), first).effect, 'notify_silent');
  const typo = revision('$typo', 3, 'CAT!');
  original.makeReplaced(typo);
  assert.equal(outcome(roomFor(original, [first, typo]), typo).effect, 'none');
  const another = revision('$another', 4, 'cat release');
  original.makeReplaced(another);
  assert.equal(outcome(roomFor(original, [first, typo, another]), another).effect, 'notify_silent');
  const removal = revision('$removal', 5, 'release');
  original.makeReplaced(removal);
  assert.equal(outcome(roomFor(original, [another, removal]), removal).effect, 'none');
  const readded = revision('$readded', 6, 'cat release');
  original.makeReplaced(readded);
  assert.equal(outcome(roomFor(original, [removal, readded]), readded).effect, 'notify_silent');
});

test('missing history, unknown bundled revisions, and stale edits stay silent', () => {
  const edit = revision('$edit', 3, 'cat');
  assert.equal(outcome(roomFor(undefined), edit).effect, 'none');
  const original = originalMessage('hello');
  assert.equal(outcome(roomFor(original, [revision('$later', 4, 'hello')]), edit).effect, 'none');
  original.event.unsigned = {
    'm.relations': { 'm.replace': { event_id: '$unknown', origin_server_ts: 2 } },
  };
  assert.equal(outcome(roomFor(original), edit).effect, 'none');
  original.event.unsigned = {
    'm.relations': { 'm.replace': { event_id: '$edit', origin_server_ts: 3 } },
  };
  assert.equal(outcome(roomFor(original), edit).effect, 'none');
});

test('another sender and changes of message type cannot introduce keyword alerts', () => {
  const original = originalMessage('hello');
  const edit = revision('$edit', 2, 'cat');
  edit.event.sender = '@mallory:test';
  assert.equal(outcome(roomFor(original), edit).effect, 'none');
  edit.event.sender = '@bob:test';
  edit.getContent()['m.new_content'].msgtype = 'm.image';
  assert.equal(outcome(roomFor(original), edit).effect, 'none');
});

test('encrypted previous revisions are not mistaken for empty text', () => {
  const original = originalMessage('hello');
  const previous = revision('$previous', 2, 'cat');
  previous.event.type = EventType.RoomMessageEncrypted;
  assert.equal(outcome(roomFor(original, [previous]), revision('$edit', 3, 'cat!')).effect, 'none');
});
