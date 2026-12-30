import assert from 'node:assert/strict';
import test from 'node:test';
import { EventItem } from '../../../backend/protocol.gen';
import { keptPreviewOf, previewOf } from './eventPreviewText';

const item = (body: EventItem['body']): EventItem =>
  ({ id: 'i', eventId: '$pinned', sender: '@ada:example.org', body } as unknown as EventItem);
const message = (body: string) =>
  item({ t: 'message', eventType: 'm.room.message', content: { msgtype: 'm.text', body } });
const said = (loose: EventItem | null | undefined) => previewOf(undefined, undefined, loose);

test('a pinned message shows its sender and text', () => {
  assert.deepEqual(said(message('Meeting at noon')), {
    sender: '@ada:example.org',
    body: 'Meeting at noon',
    muted: false,
  });
});

test('a message still loading or out of reach says so', () => {
  assert.deepEqual(said(undefined), { body: 'Loading message…', muted: true });
  assert.deepEqual(said(null), { body: 'Message unavailable', muted: true });
});

test('a deleted message says it was deleted', () => {
  const preview = said(item({ t: 'redacted' }));
  assert.equal(preview.body, 'Message deleted');
  assert.equal(preview.muted, true);
});

test('a message this device cannot decrypt says so', () => {
  assert.deepEqual(said(item({ t: 'utd', cause: 'unknown' })), {
    sender: '@ada:example.org',
    body: 'This message couldn’t be decrypted.',
    muted: true,
  });
});

test('the message as the timeline shows it now beats the copy read before', () => {
  const loose = message('Meeting at noon');
  assert.equal(previewOf(item({ t: 'redacted' }), undefined, loose).body, 'Message deleted');
  assert.equal(previewOf(undefined, message('Meeting at one'), loose).body, 'Meeting at one');
  assert.equal(
    previewOf(undefined, item({ t: 'utd', cause: 'unknown' }), loose).body,
    'This message couldn’t be decrypted.'
  );
  assert.equal(previewOf(undefined, undefined, loose).body, 'Meeting at noon');
});

test('a preview keeps its last source while no source has the event', () => {
  const pinned = message('Meeting at noon');
  const first = keptPreviewOf(undefined, '$pinned', undefined, pinned, undefined);
  assert.equal(first.preview.body, 'Meeting at noon');
  // The pinned list opens again and the event read by itself is on its way.
  const kept = keptPreviewOf(first, '$pinned', undefined, undefined, undefined);
  assert.equal(kept, first);
  // A newer source wins; another event starts over.
  const read = keptPreviewOf(kept, '$pinned', undefined, undefined, message('Meeting at one'));
  assert.equal(read.preview.body, 'Meeting at one');
  const other = keptPreviewOf(read, '$other', undefined, undefined, undefined);
  assert.equal(other.preview.body, 'Loading message…');
});
