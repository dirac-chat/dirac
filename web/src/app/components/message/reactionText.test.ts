import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reactionKind } from './reactionText';

test('pictures and emoji are told from words and from nothing', () => {
  ['👍', '❤️', '❤', '👍🏽', '👨‍👩‍👧', '🇳🇱', '1️⃣', '🎉🎉', 'mxc://example.org/wave'].forEach((emoji) => {
    assert.equal(reactionKind(emoji), 'emoji', emoji);
  });
  ['👍 250', '250', 'yes', '👍 yes', ':wave:', 'да', '.'].forEach((words) => {
    assert.equal(reactionKind(words), 'words', words);
  });
  ['', ' ', '\n', '\u200B', '\u200D\uFE0F', '\u2800', '\u3164', '\u202E'].forEach((nothing) => {
    assert.equal(reactionKind(nothing), 'nothing', JSON.stringify(nothing));
  });
});
