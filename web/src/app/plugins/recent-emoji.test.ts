import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeEmojiKey, recentEmojiList } from './recent-emoji';
import { PackImageReader } from './custom-emoji';

test('the most used emoji are shown as the board knows them, in order', () => {
  const list = recentEmojiList([
    { key: '❤' },
    { key: 'mxc://example.org/party', shortcode: 'party' },
    { key: '👍🏽' },
    { key: 'not an emoji' },
  ]);
  assert.equal(list.length, 3);
  const [heart, party, thumbs] = list;
  assert.ok(!(heart instanceof PackImageReader));
  assert.equal(heart.unicode, '❤️');
  assert.ok(party instanceof PackImageReader);
  assert.equal(party.url, 'mxc://example.org/party');
  assert.equal(party.shortcode, 'party');
  assert.ok(!(thumbs instanceof PackImageReader));
  assert.equal(thumbs.unicode, '👍🏽');
  assert.equal(thumbs.shortcode, 'thumbsup');
});

test('a custom emoji used without a shortcode still has a name', () => {
  const [emoji] = recentEmojiList([{ key: 'mxc://example.org/x' }]);
  assert.equal(emoji.shortcode, 'emoji');
});

test('keys match without presentation selectors only', () => {
  assert.equal(normalizeEmojiKey('❤️'), '❤');
  assert.equal(normalizeEmojiKey('mxc://example.org/a️'), 'mxc://example.org/a️');
  assert.notEqual(normalizeEmojiKey('👍🏽'), normalizeEmojiKey('👍'));
});
