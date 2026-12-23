import assert from 'node:assert/strict';
import test from 'node:test';
import { ADDRESS_OR_EMOJI_REG_G, JUMBO_EMOJI_REG, URL_REG } from './regex';

/** How long something takes, in milliseconds. */
const timed = (run: () => void): number => {
  const start = performance.now();
  run();
  return performance.now() - start;
};

const emojiOf = (text: string) =>
  Array.from(text.matchAll(ADDRESS_OR_EMOJI_REG_G))
    .map((match) => match[1])
    .filter(Boolean);

test('one to ten emoji and shortcodes alone are shown large', () => {
  [
    '😀',
    '👍️',
    '❤️ 🎉',
    '👨‍👩‍👧\n👋🏽',
    ':wave:',
    ':wave: 😀 :party_parrot:',
    ':two words:',
    '😀'.repeat(10),
  ].forEach((text) => assert.equal(JUMBO_EMOJI_REG.test(text), true, text));
  [
    '',
    'hello',
    '😀 hello',
    'hello 😀',
    ' 😀',
    ':wave: hello',
    ':wave: hello :wave:',
    ':wave',
    '::',
    ':wa\nve:',
    '😀'.repeat(11),
  ].forEach((text) => assert.equal(JUMBO_EMOJI_REG.test(text), false, text));
});

test('addresses are found without the punctuation after them', () => {
  assert.deepEqual('see https://example.org/a?b=c, (http://www.example.org).'.match(URL_REG), [
    'https://example.org/a?b=c',
    'http://www.example.org',
  ]);
  assert.equal('https://...'.match(URL_REG), null);
});

test('emoji are found, but not inside an address', () => {
  assert.deepEqual(emojiOf('a😀b ❤️'), ['😀', '❤️']);
  assert.deepEqual(emojiOf('👋 https://example.org/😀/a 🎉'), ['👋', '🎉']);
  assert.deepEqual(emojiOf('mailto:😀'), ['😀']);
});

test('long texts are read at once', () => {
  const texts = [
    `${':wave: '.repeat(5000)}hello`,
    `${'😀 '.repeat(10000)}hello`,
    '😀'.repeat(15000),
    `https://example.org/a${'.'.repeat(60000)}`,
  ];
  texts.forEach((text) => {
    const took = timed(() => {
      JUMBO_EMOJI_REG.test(text);
      text.match(URL_REG);
      emojiOf(text);
    });
    assert.ok(took < 200, `${text.slice(0, 12)}…: ${Math.round(took)} ms`);
  });
});
