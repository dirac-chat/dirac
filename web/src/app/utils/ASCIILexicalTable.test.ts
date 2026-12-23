import assert from 'node:assert/strict';
import test from 'node:test';
import { ASCIILexicalTable, orderKeys } from './ASCIILexicalTable';

// The table the lobby orders rooms and spaces with: every printable
// character, up to six of them.
const table = () => new ASCIILexicalTable(' '.charCodeAt(0), '~'.charCodeAt(0), 6);

const assertAscending = (keys: string[]) =>
  keys.slice(1).forEach((key, i) => {
    assert.ok(keys[i] < key, `${JSON.stringify(keys[i])} before ${JSON.stringify(key)}`);
  });

test('an order key is one to six printable ASCII characters', () => {
  const lex = table();
  [' ', '~', 'a', 'abcdef', '~~~~~~', 'A z'].forEach((key) =>
    assert.equal(lex.has(key), true, key)
  );
  ['', 'abcdefg', 'é', 'a\n', 'a\u007f', '\t', '\u{1F600}'].forEach((key) =>
    assert.equal(lex.has(key), false, JSON.stringify(key))
  );
});

test('a table is refused for characters or a length that make no key', () => {
  assert.throws(() => new ASCIILexicalTable(98, 97, 2));
  assert.throws(() => new ASCIILexicalTable(-1, 97, 2));
  assert.throws(() => new ASCIILexicalTable(97, 129, 2));
  assert.throws(() => new ASCIILexicalTable(97, 98, 0));
  assert.throws(() => new ASCIILexicalTable(97, 98, -1));
});

test('a missing key is filled in between its neighbors, which keep theirs', () => {
  const lex = table();
  const cases: (string | undefined)[][] = [
    ['a', undefined, 'b'],
    ['a', undefined, undefined, 'b', undefined],
    [undefined, 'a'],
    [undefined, undefined, 'a', 'b', undefined, 'c'],
    ['a', undefined],
    ['a', undefined, 'aa'],
  ];
  cases.forEach((keys) => {
    const given = Array.from(keys);
    const filled = orderKeys(lex, keys);
    assert.ok(filled, JSON.stringify(keys));
    assert.equal(filled.length, keys.length);
    keys.forEach((key, i) => {
      if (key !== undefined) assert.equal(filled[i], key);
    });
    filled.forEach((key) => assert.ok(lex.has(key), JSON.stringify(key)));
    assertAscending(filled);
    assert.deepEqual(keys, given, 'the keys given are left as they were');
  });
});

test('a list with no keys gets one for each item, in order', () => {
  const lex = table();
  [1, 2, 10, 500].forEach((count) => {
    const filled = orderKeys(lex, new Array(count).fill(undefined));
    assert.equal(filled?.length, count);
    filled?.forEach((key) => assert.ok(lex.has(key)));
    assertAscending(filled ?? []);
  });
  assert.deepEqual(orderKeys(lex, []), []);
});

test('keys that are all there stay as they are, whatever their order', () => {
  const lex = table();
  assert.deepEqual(orderKeys(lex, ['a', 'b', 'c']), ['a', 'b', 'c']);
  assert.deepEqual(orderKeys(lex, ['b', 'a', 'a']), ['b', 'a', 'a']);
});

test('with no room between two keys, every item gets a new one', () => {
  const lex = table();
  const cases: (string | undefined)[][] = [
    // Nothing sorts between a key and itself with the lowest character added.
    ['a', undefined, 'a '],
    ['m', undefined, 'm', 'z'],
    // Nothing sorts before the lowest key or after the highest.
    [undefined, ' ', 'z'],
    ['a', '~~~~~~', undefined],
    // Neighbors the wrong way round leave no place either.
    ['b', undefined, 'a'],
  ];
  cases.forEach((keys) => {
    const filled = orderKeys(lex, keys);
    assert.equal(filled?.length, keys.length, JSON.stringify(keys));
    filled?.forEach((key) => assert.ok(lex.has(key)));
    assertAscending(filled ?? []);
  });
});

test('more items than the table has keys for get none', () => {
  // "a", "aa", "ab", "b", "ba" and "bb" are all there are.
  const small = new ASCIILexicalTable('a'.charCodeAt(0), 'b'.charCodeAt(0), 2);
  assert.equal(orderKeys(small, new Array(7).fill(undefined)), undefined);
  assert.equal(orderKeys(small, ['a', ...new Array(6).fill(undefined)]), undefined);
});

test('the same place takes many items before the others must change', () => {
  const lex = table();
  let keys = orderKeys(lex, [undefined, undefined]);
  for (let i = 0; i < 25; i += 1) {
    assert.ok(keys);
    const next: string[] | undefined = orderKeys(lex, [keys[0], undefined, ...keys.slice(1)]);
    assert.ok(next);
    assert.deepEqual([next[0], ...next.slice(2)], keys);
    assertAscending(next);
    keys = next;
  }
});

test('every key of a table is given out, in order, before there are none left', () => {
  const small = new ASCIILexicalTable('a'.charCodeAt(0), 'c'.charCodeAt(0), 3);
  // 3 of one character, 9 of two and 27 of three.
  const all = orderKeys(small, new Array(39).fill(undefined));
  assert.equal(new Set(all).size, 39);
  assertAscending(all ?? []);
  assert.deepEqual(all?.slice(0, 5), ['a', 'aa', 'aaa', 'aab', 'aac']);
  assert.equal(all?.[38], 'ccc');
  assert.equal(orderKeys(small, new Array(40).fill(undefined)), undefined);
  // A given key keeps its place among them.
  assert.deepEqual(orderKeys(small, ['a', undefined, 'aaa']), ['a', 'aa', 'aaa']);
});

test('given keys out of order are all replaced once one is missing', () => {
  const filled = orderKeys(table(), ['b', 'a', undefined]);
  assert.equal(filled?.length, 3);
  assertAscending(filled ?? []);
});

test('the same list gets the same keys', () => {
  const keys = [undefined, 'g', undefined, undefined];
  assert.deepEqual(orderKeys(table(), keys), orderKeys(table(), keys));
});
