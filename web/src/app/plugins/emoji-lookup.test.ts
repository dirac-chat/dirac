import test from 'node:test';
import assert from 'node:assert/strict';
import type * as EmojiModule from './emoji';

let moduleCase = 0;
/** The module as a page has it that has loaded no emoji data yet. */
const freshPage = (): Promise<typeof EmojiModule> => {
  moduleCase += 1;
  return import(`./emoji.ts?case=${moduleCase}`);
};

test('the groups of the board have their names and their order', async () => {
  const { EmojiGroupId, loadEmojiCatalog } = await freshPage();
  const names = ['People', 'Nature', 'Food', 'Activity', 'Travel', 'Object', 'Symbol', 'Flag'];
  assert.deepEqual({ ...EmojiGroupId }, Object.fromEntries(names.map((name) => [name, name])));

  const { emojiGroups, emojis } = await loadEmojiCatalog();
  assert.deepEqual(
    emojiGroups.map(({ id, order }) => [id, order]),
    names.map((name, index) => [name, index])
  );
  // Every emoji is in one group, as the same object the whole list has.
  const grouped = emojiGroups.flatMap((group) => group.emojis);
  assert.equal(grouped.length, emojis.length);
  assert.deepEqual(new Set(grouped), new Set(emojis));
  assert.deepEqual(
    emojiGroups.map((group) => group.emojis[0].unicode),
    ['😀', '🐵', '🍇', '🎃', '🌍', '👓', '🇦', '🏁']
  );
  emojis.forEach(({ hexcode, unicode, label, shortcode }) => {
    assert.ok(hexcode && unicode && label && shortcode, `${hexcode} is whole`);
  });
});

test('the emoji data loads once, on demand, and is the same for all', async () => {
  const { getLoadedEmojiCatalog, loadEmojiCatalog } = await freshPage();
  // Compared here and not by `equal`, which would print all of the data.
  assert.ok(getLoadedEmojiCatalog() === undefined);
  const [first, second] = await Promise.all([loadEmojiCatalog(), loadEmojiCatalog()]);
  assert.ok(first === second);
  assert.ok(getLoadedEmojiCatalog() === first);
  assert.ok((await loadEmojiCatalog()) === first);
});

test('data that is handed in is what everyone gets, without a load', async () => {
  const { getLoadedEmojiCatalog, loadEmojiCatalog, lookupRecentNativeEmoji, registerEmojiCatalog } =
    await freshPage();
  const only = { hexcode: '1F680', unicode: '🚀', label: 'a rocket', shortcode: 'whoosh' };
  const catalog = {
    emojis: [only],
    emojiGroups: [],
    nativeEmojiByKey: new Map([['🚀', only]]),
  };
  registerEmojiCatalog(catalog);
  assert.ok(getLoadedEmojiCatalog() === catalog);
  assert.ok((await loadEmojiCatalog()) === catalog);
  assert.equal(lookupRecentNativeEmoji('🚀'), only);
  assert.equal(lookupRecentNativeEmoji('👍'), undefined);
});

test('a recent emoji is known before the emoji data is there', async () => {
  const { loadEmojiCatalog, lookupRecentNativeEmoji } = await freshPage();
  // Keyed without presentation selectors; what is drawn has them again.
  assert.deepEqual(lookupRecentNativeEmoji('❤'), {
    hexcode: '2764',
    unicode: '❤️',
    label: 'heart',
    shortcode: 'heart',
  });
  assert.deepEqual(lookupRecentNativeEmoji('😂'), {
    hexcode: '1F602',
    unicode: '😂',
    label: 'joy',
    shortcode: 'joy',
  });
  // Until then its label is its shortcode, with spaces.
  assert.equal(lookupRecentNativeEmoji('🙂')?.label, 'slight smile');
  // With a skin tone it has the shortcode of the emoji without one.
  assert.deepEqual(
    ['👍🏽', '✌🏿', '🧑🏻‍🤝‍🧑🏿'].map((key) => {
      const found = lookupRecentNativeEmoji(key);
      return [found?.unicode, found?.shortcode];
    }),
    [
      ['👍🏽', 'thumbsup'],
      ['✌🏿', 'v'],
      ['🧑🏻‍🤝‍🧑🏿', 'people_holding_hands'],
    ]
  );
  // The same key gives the same object.
  assert.equal(lookupRecentNativeEmoji('😂'), lookupRecentNativeEmoji('😂'));
  ['', '❤️', 'joy', ':joy:', 'a', '🏽', '😂😂', '😂🏽', 'mxc://example.org/joy'].forEach((key) =>
    assert.equal(lookupRecentNativeEmoji(key), undefined, `"${key}" is no emoji's key`)
  );

  // Once the data is there, its own entry is given, with the whole label.
  const { emojis } = await loadEmojiCatalog();
  const smile = emojis.find(({ unicode }) => unicode === '🙂');
  assert.equal(lookupRecentNativeEmoji('🙂'), smile);
  assert.equal(smile?.label, 'slightly smiling face');
  assert.equal(lookupRecentNativeEmoji('👍🏽')?.label, 'thumbs up: medium skin tone');
  assert.equal(lookupRecentNativeEmoji(''), undefined);
  assert.equal(lookupRecentNativeEmoji('❤️'), undefined);
});

test('a hexcode gives the shortcode, with its skin tones', async () => {
  const { getHexcodeForEmoji, getShortcodeFor } = await freshPage();
  assert.equal(getShortcodeFor('1F44D'), 'thumbsup');
  assert.equal(getShortcodeFor('1F44D-1F3FB'), 'thumbsup_tone1');
  assert.equal(getShortcodeFor('1F44D-1F3FF'), 'thumbsup_tone5');
  assert.equal(
    getShortcodeFor('1F9D1-1F3FB-200D-1F91D-200D-1F9D1-1F3FF'),
    'people_holding_hands_tone1_tone5'
  );
  assert.equal(getShortcodeFor('1F3FB'), 'tone1');
  ['', '1f44d', '👍', 'FFFF-1F3FB'].forEach((hexcode) =>
    assert.equal(getShortcodeFor(hexcode), undefined, `"${hexcode}" has none`)
  );

  // From the emoji of a reaction to its name, as the reactions do it.
  assert.equal(getHexcodeForEmoji('👍🏽'), '1F44D-1F3FD');
  assert.equal(getHexcodeForEmoji('❤️'), '2764');
  assert.equal(getHexcodeForEmoji('❤'), '2764');
  assert.equal(getShortcodeFor(getHexcodeForEmoji('❤️')), 'heart');
});
