import assert from 'node:assert/strict';
import test from 'node:test';
import { EventItem } from '../../../backend/protocol.gen';
import { keptPreviewOf, previewOf, previewOfRawEvent } from './eventPreviewText';

const message = (body: string, extra: Record<string, unknown> = {}) => ({
  type: 'm.room.message',
  sender: '@ada:example.org',
  event_id: '$pinned',
  content: { msgtype: 'm.text', body },
  ...extra,
});

test('a pinned message shows its sender and text', () => {
  assert.deepEqual(previewOfRawEvent(message('Meeting at noon')), {
    sender: '@ada:example.org',
    body: 'Meeting at noon',
    muted: false,
  });
});

test('a message still loading or out of reach says so', () => {
  assert.equal(previewOfRawEvent(undefined).body, 'Loading message…');
  assert.equal(previewOfRawEvent(null).body, 'Message unavailable');
});

test('a deleted message says it was deleted', () => {
  const preview = previewOfRawEvent(
    message('', { content: {}, unsigned: { redacted_because: { type: 'm.room.redaction' } } })
  );
  assert.equal(preview.body, 'Message deleted');
  assert.equal(preview.muted, true);
});

test('the latest edit the homeserver bundled is shown', () => {
  const preview = previewOfRawEvent(
    message('Meeting at noon', {
      unsigned: {
        'm.relations': {
          'm.replace': {
            content: { 'm.new_content': { msgtype: 'm.text', body: 'Meeting at one' } },
          },
        },
      },
    })
  );
  assert.equal(preview.body, 'Meeting at one');
});

test('a message this device cannot decrypt says so', () => {
  assert.deepEqual(
    previewOfRawEvent({
      type: 'm.room.encrypted',
      sender: '@ada:example.org',
      content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'AwgA' },
    }),
    { sender: '@ada:example.org', body: 'This message couldn’t be decrypted.', muted: true }
  );
});

const item = (body: EventItem['body']): EventItem =>
  ({ id: 'i', eventId: '$pinned', sender: '@ada:example.org', body } as unknown as EventItem);

test('the message as the timeline shows it now beats the copy fetched before', () => {
  const fetched = message('Meeting at noon');
  assert.equal(previewOf(item({ t: 'redacted' }), undefined, fetched).body, 'Message deleted');
  const edited = item({
    t: 'message',
    eventType: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Meeting at one' },
  });
  assert.equal(previewOf(undefined, edited, fetched).body, 'Meeting at one');
  assert.equal(
    previewOf(undefined, item({ t: 'utd', cause: 'unknown' }), fetched).body,
    'This message couldn’t be decrypted.'
  );
  assert.equal(previewOf(undefined, undefined, fetched).body, 'Meeting at noon');
});

test('a preview keeps its last source while no source has the event', () => {
  const pinned = item({
    t: 'message',
    eventType: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Meeting at noon' },
  } as unknown as EventItem['body']);
  const first = keptPreviewOf(undefined, '$pinned', undefined, pinned, undefined);
  assert.equal(first.preview.body, 'Meeting at noon');
  // The pinned list opens again and the homeserver's copy is on its way.
  const kept = keptPreviewOf(first, '$pinned', undefined, undefined, undefined);
  assert.equal(kept, first);
  // A newer source wins; another event starts over.
  const fetched = keptPreviewOf(kept, '$pinned', undefined, undefined, message('Meeting at one'));
  assert.equal(fetched.preview.body, 'Meeting at one');
  const other = keptPreviewOf(fetched, '$other', undefined, undefined, undefined);
  assert.equal(other.preview.body, 'Loading message…');
});
