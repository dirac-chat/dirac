import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeEmojiKey,
  quickReactionList,
  RecentEmojiList,
  recentEmojiList,
} from './recent-emoji';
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

const reactionKeys = (list: RecentEmojiList) =>
  list.map((emoji) => ('url' in emoji ? emoji.url : emoji.unicode));

test('quick reactions offer four defaults without history', () => {
  const list = quickReactionList([]);
  assert.deepEqual(reactionKeys(list), ['👍', '❤️', '😂', '🎉']);
  assert.deepEqual(list, recentEmojiList(['👍', '❤', '😂', '🎉'].map((key) => ({ key }))));
});

test('one used reaction comes before the first three defaults', () => {
  const list = quickReactionList(recentEmojiList([{ key: '🐙' }]));
  assert.deepEqual(reactionKeys(list), ['🐙', '👍', '❤️', '😂']);
});

test('a used default fills just one slot even if its key lacks a presentation selector', () => {
  const list = quickReactionList(recentEmojiList([{ key: '❤' }]));
  assert.deepEqual(reactionKeys(list), ['❤️', '👍', '😂', '🎉']);
});

test('four or more used reactions fill the row in usage order', () => {
  const recent = recentEmojiList(['🐙', '🚀', '🐱', '🙏', '🐢'].map((key) => ({ key })));
  assert.deepEqual(quickReactionList(recent.slice(0, 4)), recent.slice(0, 4));
  assert.deepEqual(quickReactionList(recent), recent.slice(0, 4));
});

test('a custom reaction keeps its place and shortcode', () => {
  const url = 'mxc://example.org/party';
  const recent = recentEmojiList([{ key: '🚀' }, { key: url, shortcode: 'party' }]);
  const list = quickReactionList(recent);
  assert.deepEqual(reactionKeys(list), ['🚀', url, '👍', '❤️']);
  assert.equal(list[1], recent[1]);
  assert.equal(list[1].shortcode, 'party');
});
