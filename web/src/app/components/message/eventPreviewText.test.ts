import assert from 'node:assert/strict';
import test from 'node:test';
import { previewOfRawEvent } from './eventPreviewText';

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
