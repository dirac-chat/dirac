import assert from 'node:assert/strict';
import test from 'node:test';
import { annotationsWithKey, shortcodeOf } from './reactionShortcode';

const reaction = (id: string, key: string, extra: Record<string, unknown> = {}) => ({
  event_id: id,
  type: 'm.reaction',
  content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$target', key }, ...extra },
});

test('the reactions with the key are found, encrypted ones too', () => {
  const key = 'mxc://example.org/party';
  const encrypted = {
    event_id: '$secret',
    type: 'm.room.encrypted',
    content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$target', key } },
  };
  const found = annotationsWithKey(
    [reaction('$a', '👍'), reaction('$b', key, { shortcode: 'party' }), encrypted],
    key
  ).map((event) => event.event_id);
  assert.deepEqual(found, ['$b', '$secret']);
  assert.deepEqual(annotationsWithKey(undefined, key), []);
});

test('the shortcode comes from the reaction itself', () => {
  assert.equal(
    shortcodeOf(reaction('$b', 'mxc://example.org/party', { shortcode: 'party' })),
    'party'
  );
  assert.equal(shortcodeOf(reaction('$c', 'mxc://example.org/party')), undefined);
  assert.equal(shortcodeOf(null), undefined);
});
