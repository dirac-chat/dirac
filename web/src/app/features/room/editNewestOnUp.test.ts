import assert from 'node:assert/strict';
import test from 'node:test';
import { newestEditable } from './message/messageEdit';
import { EventItem, JsonValue, TimelineItem } from '../../../backend/protocol.gen';

const own = '@writer:example.org';

const item = (id: string, fields: Partial<EventItem>, content?: object): TimelineItem => ({
  kind: 'event',
  id,
  eventId: `$${id}`,
  sender: own,
  ts: 1,
  isOwn: true,
  editable: true,
  senderNameAmbiguous: false,
  edited: false,
  previousContents: [],
  canReply: true,
  highlighted: false,
  body: {
    t: 'message',
    eventType: 'm.room.message',
    content: (content ?? { msgtype: 'm.text', body: id }) as JsonValue,
  },
  reactions: [],
  receipts: [],
  ...fields,
});

const pending = { eventId: undefined, sendState: { t: 'pending', since: 1 } } as const;

test('the up arrow edits the newest message, also while it is on its way', () => {
  const items = [item('older', {}), item('newest', pending)];
  assert.equal(newestEditable(items)?.id, 'newest');
});

test('the up arrow edits a message acknowledged but not yet back from sync', () => {
  const items = [item('older', {}), item('acknowledged', { sendState: { t: 'sent' } })];
  assert.equal(newestEditable(items)?.id, 'acknowledged');
});

test('the up arrow passes over what cannot be edited', () => {
  const items = [
    item('text', {}),
    item('theirs', { isOwn: false, editable: false, sender: '@other:example.org' }),
    item('uploading', pending, { msgtype: 'm.image', body: 'cat.png' }),
    item('deleted', { body: { t: 'redacted' } } as Partial<EventItem>),
  ];
  assert.equal(newestEditable(items)?.id, 'text');
  assert.equal(newestEditable([]), undefined);
});
