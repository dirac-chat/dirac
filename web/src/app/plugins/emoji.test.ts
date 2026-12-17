import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getShortcodeFor, IEmoji, loadEmojiCatalog, lookupRecentNativeEmoji } from './emoji';
import { getEmoticonSearchStr } from './utils';
// Every shortcode the emoji board and the composer found with emojibase-data
// 15.3.2, by the hexcode of its emoji.
import shortcodes15 from './emoji-shortcodes-15.json';

const normHex = (hex: string) => hex.replace(/-FE0F/g, '');
const stripFe0f = (value: string) => value.replace(/\uFE0F/g, '');

// The names search matches as shortcodes: the one shown and its aliases.
const shortcodesOf = (emoji: IEmoji): string[] => [emoji.shortcode, ...(emoji.shortcodes ?? [])];

const searchNames = (emoji: IEmoji): string[] => {
  const names = getEmoticonSearchStr(emoji, '');
  return Array.isArray(names) ? names : [names];
};

test('synchronous shortcode lookup matches raw joypixels/emojibase for every hexcode', () => {
  const joypixels = JSON.parse(
    readFileSync(
      new URL('../../../node_modules/emojibase-data/en/shortcodes/joypixels.json', import.meta.url),
      'utf8'
    )
  ) as Record<string, string | string[]>;
  const emojibase = JSON.parse(
    readFileSync(
      new URL('../../../node_modules/emojibase-data/en/shortcodes/emojibase.json', import.meta.url),
      'utf8'
    )
  ) as Record<string, string | string[]>;

  const allHex = new Set([...Object.keys(joypixels), ...Object.keys(emojibase)]);
  const mismatches: string[] = [];
  allHex.forEach((hex) => {
    const raw = joypixels[hex] || emojibase[hex];
    const expected = Array.isArray(raw) ? raw[0] : raw;
    const actual = getShortcodeFor(hex);
    if (actual !== expected) {
      mismatches.push(`${hex}: expected ${expected}, got ${actual}`);
    }
  });
  assert.deepEqual(mismatches, []);
  assert.equal(getShortcodeFor('NOT-A-HEXCODE'), undefined);
});

test('lightweight recent-emoji lookup matches the full catalog and rejects undrawable emoji', async () => {
  // Verify the lightweight path BEFORE loading the lazy full catalog chunk.
  const pickerEmoji = readFileSync(
    new URL('../../../../backend/core/tests/picker-emoji.txt', import.meta.url),
    'utf8'
  )
    .split('\n')
    .filter(Boolean);
  const lightweightResults = new Map<string, { unicode: string; shortcode: string }>();
  pickerEmoji.forEach((unicode) => {
    const key = stripFe0f(unicode);
    const actual = lookupRecentNativeEmoji(key);
    assert.ok(actual, `lightweight lookup missing for ${unicode}`);
    lightweightResults.set(key, { unicode: actual.unicode, shortcode: actual.shortcode });
  });
  assert.equal(lookupRecentNativeEmoji('not an emoji'), undefined);

  // Verify undrawable emoji (Emoji > 15.1) are rejected on the lightweight path too.
  const versions = JSON.parse(
    readFileSync(
      new URL('../../../node_modules/emojibase-data/versions/emoji.json', import.meta.url),
      'utf8'
    )
  ) as Record<string, string[]>;
  const newer = Object.entries(versions)
    .filter(([version]) => Number(version) > 15.1)
    .flatMap(([, hexcodes]) => hexcodes);
  newer.forEach((hex) => {
    const unicode = String.fromCodePoint(...hex.split('-').map((p) => Number.parseInt(p, 16)));
    assert.equal(lookupRecentNativeEmoji(stripFe0f(unicode)), undefined);
  });

  // Now load the lazy full catalog chunk and verify 100% agreement & caching.
  const catalog = await loadEmojiCatalog();
  const cached = await loadEmojiCatalog();
  assert.equal(cached, catalog);

  catalog.nativeEmojiByKey.forEach((expected, key) => {
    const light = lightweightResults.get(key);
    assert.ok(light, `missing lightweight entry for ${key}`);
    assert.equal(light.unicode, expected.unicode);
    assert.equal(light.shortcode, expected.shortcode);
    assert.equal(lookupRecentNativeEmoji(key), expected);
  });
});

test('every shortcode of the earlier emoji data still finds its emoji and no other', async () => {
  const { emojis } = await loadEmojiCatalog();
  // Pre-index shortcode -> matching emojis (normalized hexcode + raw hexcode) so checks are O(N).
  const byShortcode = new Map<string, Array<{ norm: string; raw: string }>>();
  emojis.forEach((emoji) => {
    const entry = { norm: normHex(emoji.hexcode), raw: emoji.hexcode };
    shortcodesOf(emoji).forEach((code) => {
      let list = byShortcode.get(code);
      if (!list) {
        list = [];
        byShortcode.set(code, list);
      }
      list.push(entry);
    });
  });

  const lost: [string, string][] = [];
  const moved: string[] = [];
  Object.entries(shortcodes15 as Record<string, string>).forEach(([shortcode, hexcode]) => {
    const norm = normHex(hexcode);
    const matches = byShortcode.get(shortcode) ?? [];
    if (!matches.some((e) => e.norm === norm)) lost.push([shortcode, hexcode]);
    matches.forEach((e) => {
      if (e.norm !== norm) moved.push(`${shortcode}: ${hexcode} -> ${e.raw}`);
    });
  });
  assert.deepEqual(lost, []);
  assert.deepEqual(moved, []);
});

test('a renamed shortcode is found under its old name but shows the new one', async () => {
  const { emojis } = await loadEmojiCatalog();
  const walking = emojis.find((emoji) => emoji.hexcode === '1F6B6-200D-27A1-FE0F');
  assert.ok(walking);
  assert.equal(walking.shortcode, 'person_walking_facing_right');
  assert.ok(searchNames(walking).includes('person_walking_right'));

  const family = emojis.find((emoji) => emoji.hexcode === '1F9D1-200D-1F9D1-200D-1F9D2');
  assert.ok(family);
  assert.equal(family.shortcode, 'family_adult_adult_child');
  assert.ok(searchNames(family).includes('family_aac'));
});

test('the backend checks that it learns every emoji the picker offers', async () => {
  const { emojis } = await loadEmojiCatalog();
  // backend/core/tests/picker-emoji.txt, which the backend's unit test of
  // recent emoji reads: written again from this list when it changes.
  const offered = emojis.flatMap((emoji) => [
    emoji.unicode,
    ...(emoji.skins ?? []).map((skin) => skin.unicode),
  ]);
  const listed = readFileSync(
    new URL('../../../../backend/core/tests/picker-emoji.txt', import.meta.url),
    'utf8'
  );
  assert.deepEqual(listed.split('\n').filter(Boolean), offered);
});

test('the board offers only emoji the bundled Twemoji 15.1 font draws', async () => {
  const { emojis } = await loadEmojiCatalog();
  const versions = JSON.parse(
    readFileSync(
      new URL('../../../node_modules/emojibase-data/versions/emoji.json', import.meta.url),
      'utf8'
    )
  ) as Record<string, string[]>;
  const newer = new Set(
    Object.entries(versions)
      .filter(([version]) => Number(version) > 15.1)
      .flatMap(([, hexcodes]) => hexcodes)
  );
  const offered = emojis.flatMap((emoji) => [
    emoji.hexcode,
    ...(emoji.skins ?? []).map((skin) => skin.hexcode),
  ]);
  assert.deepEqual(
    offered.filter((hexcode) => newer.has(hexcode)),
    []
  );
  // U+1FAEB (Emoji 16 and later) drew as a box with its code.
  assert.ok(!offered.includes('1FAEB'));
  // Emoji 15.1 is still offered.
  assert.ok(offered.includes('1F9D1-200D-1F9D1-200D-1F9D2'));
});
