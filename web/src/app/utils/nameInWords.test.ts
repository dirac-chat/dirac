import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nameInWords } from './nameInWords';

test('a name that runs like the words around it stays as it is', () => {
  ['Ada Quill', 'Zoë 🎉', '日本', '', 'Ada\u200Bx'].forEach((name) => {
    assert.equal(nameInWords(name), name);
  });
});

test('a name that runs the other way is set apart, with all that is in it', () => {
  assert.equal(nameInWords('דוד'), '\u2068דוד\u2069');
  assert.equal(nameInWords('Ada\u200F'), '\u2068Ada\u200F\u2069');
  assert.equal(nameInWords('a\u202Eb'), '\u2068a\u202Eb\u2069');
});

test('a name ends where it ends, whatever signs are in it', () => {
  // One that would end it early goes; one that is left open is ended.
  assert.equal(nameInWords('a\u2069\u202Eb'), '\u2068a\u202Eb\u2069');
  assert.equal(nameInWords('a\u2067b'), '\u2068a\u2067b\u2069\u2069');
  assert.equal(nameInWords('a\u2067b\u2069c\u2069'), '\u2068a\u2067b\u2069c\u2069');
});
