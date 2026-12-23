import assert from 'node:assert/strict';
import test from 'node:test';
import { UseAsyncSearchOptions, orderSearchItems } from './useAsyncSearch';

const CONTAIN: UseAsyncSearchOptions = { matchOptions: { contain: true } };
const SPACES: UseAsyncSearchOptions = { ...CONTAIN, normalizeOptions: { ignoreWhitespace: false } };

const order = (query: string, items: string[], options = CONTAIN) =>
  orderSearchItems(query, items, (item) => item, options);

test('the closest matches come first: the whole word, then its start, then elsewhere', () => {
  assert.deepEqual(order('ann', ['joann', 'hannah', 'anna', 'ann']), [
    'ann',
    'anna',
    'hannah',
    'joann',
  ]);
  // A later whole word is closer than the start of a longer one.
  assert.deepEqual(order('ann', ['joann', 'anna', 'mary ann', 'Ann Lee', 'ann'], SPACES), [
    'ann',
    'Ann Lee',
    'mary ann',
    'anna',
    'joann',
  ]);
});

test('an underscore ends a word, as in the names of emoji', () => {
  assert.deepEqual(
    order('smile', [':asmile:', ':smiley:', ':big_smile:', ':smile_cat:', ':smile:']),
    [':smile:', ':smile_cat:', ':big_smile:', ':smiley:', ':asmile:']
  );
});

test('of two equal matches the shorter comes first', () => {
  assert.deepEqual(order('hall', ['hallways', 'halls', 'hallway']), [
    'halls',
    'hallway',
    'hallways',
  ]);
});

test('equal items keep their order, and those that do not match come last', () => {
  const items = [
    { id: 1, name: 'x' },
    { id: 2, name: 'ann' },
    { id: 3, name: 'y' },
    { id: 4, name: 'ann' },
  ];
  const ordered = orderSearchItems('ann', items, (item) => item.name, CONTAIN);
  assert.deepEqual(
    ordered.map((item) => item.id),
    [2, 4, 1, 3]
  );
  // The items themselves, in a new list.
  assert.equal(ordered[0], items[1]);
  assert.deepEqual(
    items.map((item) => item.id),
    [1, 2, 3, 4]
  );
});

test('an item with several names is ordered by the first that matches', () => {
  const items = [
    ['zebra', 'xhorse'],
    ['mule', 'horse', 'xxhorse'],
  ];
  assert.deepEqual(
    orderSearchItems('horse', items, (names) => names, CONTAIN),
    [items[1], items[0]]
  );
});

test('the names may depend on the query', () => {
  const asked = new Set<string>();
  orderSearchItems(
    'bo',
    ['a', 'b'],
    (item, query) => {
      asked.add(query);
      return item;
    },
    CONTAIN
  );
  assert.deepEqual(Array.from(asked), ['bo']);
});

test('of two matches inside a word the earlier comes first, then the shorter text', () => {
  assert.deepEqual(order('ann', ['xxannxxxx', 'xxann', 'xannxxxxxxxx', 'xxxann']), [
    'xannxxxxxxxx',
    'xxann',
    'xxannxxxx',
    'xxxann',
  ]);
});

test('awkward names take no longer than others of their length', () => {
  const size = 64 * 1024;
  const start = performance.now();
  order('aaaa', ['a'.repeat(size), 'a '.repeat(size), '_aaaa'.repeat(size), '.'.repeat(size)]);
  assert.ok(performance.now() - start < 500);
});

test('signs in a query stand for themselves', () => {
  ['.', '*', '(', '[a', '\\', '+1', 'c++', '$', '^', '|', '{2}', '-'].forEach((query) => {
    const ordered = order(query, ['abc', `ab${query}`, query]);
    assert.deepEqual(ordered.slice(0, 2).sort(), [query, `ab${query}`].sort(), query);
    assert.equal(ordered[2], 'abc', query);
  });
});
