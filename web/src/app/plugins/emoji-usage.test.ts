import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EMOJI_HALF_LIFE,
  EmojiUsageOperation,
  extractMessageEmojis,
  normalizeEmojiKey,
  rankEmojiUsage,
  readUsageOperations,
  scoreEmojiUsage,
} from './emoji-usage';

const time = 1800000000000;
const op = (
  id: string,
  kind: EmojiUsageOperation['kind'],
  keys: string[],
  at = time,
  target = id
): EmojiUsageOperation => ({
  id,
  kind,
  at,
  target,
  emojis: keys.map((key) => ({ key: normalizeEmojiKey(key) })),
});

test('all three actions have the agreed weights', () => {
  const scores = scoreEmojiUsage(
    [op('a', 'message', ['😂']), op('b', 'reaction', ['👍']), op('c', 'join', ['🎉'])],
    time
  );
  assert.deepEqual(
    scores.map(({ reaction, message }) => [reaction, message]),
    [
      [0.25, 1],
      [1, 0.25],
      [0.5, 0.125],
    ]
  );
  assert.deepEqual(
    rankEmojiUsage(scores, 'reaction').map((e) => e.key),
    ['👍', '🎉', '😂']
  );
  assert.deepEqual(
    rankEmojiUsage(scores, 'message').map((e) => e.key),
    ['😂', '👍', '🎉']
  );
});

test('two-week decay lets new habits outrank old ones', () => {
  const scores = scoreEmojiUsage(
    [op('old', 'reaction', ['👍'], time - EMOJI_HALF_LIFE * 2), op('new', 'join', ['🎉'])],
    time
  );
  assert.equal(scores.find((e) => e.key === '👍')?.reaction, 0.25);
  assert.equal(rankEmojiUsage(scores, 'reaction')[0].key, '🎉');
});

test('ties use most recent contribution, independent of arrival order', () => {
  const first = op('old', 'reaction', ['👍'], time - EMOJI_HALF_LIFE);
  const second = op('new', 'join', ['🎉']);
  const ranked = (ops: EmojiUsageOperation[]) =>
    rankEmojiUsage(scoreEmojiUsage(ops, time), 'reaction');
  assert.equal(ranked([first, second])[0].key, '🎉');
  assert.deepEqual(ranked([first, second]), ranked([second, first]));
});

test('retries and echoes do not double count; removal reverses the original weight', () => {
  const original = op('original', 'join', ['👍'], time - EMOJI_HALF_LIFE);
  const independent = op('other', 'message', ['👍']);
  const remove = op('redact', 'remove', [], time, 'original');
  const scores = scoreEmojiUsage([original, original, independent, remove], time);
  assert.equal(scores[0].reaction, 0.25);
  assert.equal(scores[0].message, 1);
  assert.equal(scoreEmojiUsage([original, original], time)[0].reaction, 0.25);
});

test('edit preserves unchanged timestamps and updates only changed emojis', () => {
  const original = op('original', 'message', ['👍', '😂'], time - EMOJI_HALF_LIFE);
  const edit = op('edit', 'edit', ['👍', '🎉'], time, 'original');
  const scores = scoreEmojiUsage([original, edit], time);
  assert.equal(scores.find((e) => e.key === '👍')?.message, 0.5);
  assert.equal(scores.find((e) => e.key === '🎉')?.message, 1);
  assert.equal(
    scores.some((e) => e.key === '😂'),
    false
  );
  const redactedEdit = op('remove-edit', 'remove', [], time + 1, 'edit');
  assert.deepEqual(
    scoreEmojiUsage([original, edit, redactedEdit], time),
    scoreEmojiUsage([original], time)
  );
});

test('edits of pre-migration messages never import unchanged old emojis', () => {
  const edit = { ...op('a', 'edit', ['👍', '🎉'], time, 'old'), baseline: [{ key: '👍' }] };
  const second = {
    ...op('b', 'edit', ['👍', '🎉', '😂'], time + 1, 'old'),
    baseline: [{ key: '👍' }],
  };
  const scores = scoreEmojiUsage([edit, second], time + 1);
  assert.equal(
    scores.some((e) => e.key === '👍'),
    false
  );
  assert.equal(scores.length, 2);
});

test('removing then readding an emoji in an edit creates just one contribution', () => {
  const initial = op('a', 'message', ['👍'], time - EMOJI_HALF_LIFE);
  const remove = op('b', 'edit', [], time - 2, 'a');
  const readd = { ...op('c', 'edit', ['👍'], time, 'a'), baseline: [{ key: '👍' }] };
  assert.equal(scoreEmojiUsage([initial, remove, readd], time)[0].message, 1);
});

test('extracts distinct Unicode and custom emojis without counting quoted content or fallbacks', () => {
  const content = {
    body: '😂😂 👎 fallback',
    format: 'org.matrix.custom.html',
    formatted_body:
      '<mx-reply>👎</mx-reply>😂😂 <code>👍</code><blockquote>💀</blockquote>' +
      '<img data-mx-emoticon src="mxc://server/party" alt="🎉" />' +
      '<img data-mx-emoticon src="mxc://server/party" alt="party" />',
  };
  assert.deepEqual(extractMessageEmojis(content), [
    { key: '😂' },
    { key: 'mxc://server/party', shortcode: 'party' },
  ]);
  assert.deepEqual(extractMessageEmojis({ body: '> <@other:server> 👎\n\n😂😂' }), [{ key: '😂' }]);
});

test('keeps skin tones and joined sequences intact and normalizes presentation variants', () => {
  const list = extractMessageEmojis({ body: '👍 👍🏽 ❤️ ❤ 👩‍💻 1️⃣' });
  assert.equal(list.filter((e) => e.key === '❤').length, 1);
  assert.ok(list.some((e) => e.key === '👍🏽'));
  assert.ok(list.some((e) => e.key === '👩‍💻'));
  assert.ok(list.some((e) => e.key === '1⃣'));
  assert.equal(
    list.some((e) => e.key === '👩'),
    false
  );
});

test('bad stored data cannot introduce unknown emojis or nonfinite scores', () => {
  const operations = readUsageOperations({
    operations: [
      { ...op('a', 'message', ['😂', 'bogus', '😂']), at: Infinity },
      { ...op('b', 'message', ['😂', 'bogus', '😂']), at: time },
      null,
      {},
    ],
  });
  assert.equal(operations.length, 1);
  assert.deepEqual(operations[0].emojis, [{ key: '😂' }]);
});
