import assert from 'node:assert/strict';
import test from 'node:test';
import { PackImageReader } from './custom-emoji';
import type { IEmoji } from './emoji';
import { getEmoticonSearchStr } from './utils';

test('a custom emoji is found by its shortcode between colons, and by its body', () => {
  const url = 'mxc://example.org/wave';
  assert.equal(getEmoticonSearchStr(new PackImageReader('wave', url, {}), 'w'), ':wave:');
  assert.equal(getEmoticonSearchStr(new PackImageReader('wave', url, { body: '' }), 'w'), ':wave:');
  assert.deepEqual(
    getEmoticonSearchStr(new PackImageReader('wave', url, { body: 'Waving cat' }), 'w'),
    [':wave:', 'Waving cat']
  );
});

test('an emoji is found by its shortcode between colons, its name and its other shortcodes', () => {
  const emoji = { unicode: '\u{1F44B}', hexcode: '1F44B', label: 'waving hand', shortcode: 'wave' };
  assert.deepEqual(getEmoticonSearchStr(emoji as IEmoji, 'w'), [':wave:', 'waving hand']);
  const shortcodes = ['waving_hand', 'hello'];
  assert.deepEqual(getEmoticonSearchStr({ ...emoji, shortcodes } as IEmoji, 'w'), [
    ':wave:',
    'waving hand',
    'waving_hand',
    'hello',
  ]);
  assert.deepEqual(shortcodes, ['waving_hand', 'hello'], 'the emoji is left as it is');
});
