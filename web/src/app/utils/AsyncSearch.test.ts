import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncSearch, KeptSearch, matchQuery } from './AsyncSearch';

const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 30);
  });
const until = async (done: () => boolean, tries = 200): Promise<void> => {
  if (done() || tries === 0) return;
  await settle();
  await until(done, tries - 1);
};

// A match slow enough that the search takes several 8 ms slices.
const slowMatch = (item: string, query: string) => {
  const start = performance.now();
  while (performance.now() - start < 0.2);
  return matchQuery(item, query);
};

test('a search that takes several slices answers once, with the whole result', async () => {
  const list = Array.from({ length: 200 }, (_, i) => `a${i}`);
  const answers: number[] = [];
  const [search] = AsyncSearch(list, slowMatch, (items) => answers.push(items.length));
  search('a');
  await until(() => answers.length > 0);
  await settle();
  assert.deepEqual(answers, [200]);
});

test('a list that changes keeps the shown result until the new one is whole', async () => {
  const shown: (string[] | undefined)[] = [];
  const kept = new KeptSearch<string, string[]>((result) => shown.push(result));
  const toResult = (items: string[]) => Array.from(items);
  kept.source(['ana', 'bo', 'anton'], matchQuery, toResult);
  kept.search('an');
  await until(() => shown.length > 0);
  assert.deepEqual(shown, [['ana', 'anton']]);

  // A member joined: the same query runs over the new list.
  const bigger = Array.from({ length: 200 }, (_, i) => `an${i}`);
  kept.source(['ana', 'bo', 'anton', ...bigger], slowMatch, toResult);
  await until(() => shown.length > 1);
  await settle();
  assert.equal(shown.length, 2, 'one new answer, never an empty or partial one');
  assert.equal(shown[1]?.length, 202);
});

test('a query given before the list runs when the list arrives', async () => {
  const shown: (string[] | undefined)[] = [];
  const kept = new KeptSearch<string, string[]>((result) => shown.push(result));
  kept.search('b');
  kept.source(['ana', 'bo'], matchQuery, (items) => Array.from(items));
  await until(() => shown.length > 0);
  assert.deepEqual(shown, [['bo']]);
});

test('only a reset clears the result, and a list change after it searches nothing', async () => {
  const shown: (string[] | undefined)[] = [];
  const kept = new KeptSearch<string, string[]>((result) => shown.push(result));
  kept.source(['ana', 'bo'], matchQuery, (items) => Array.from(items));
  kept.search('a');
  await until(() => shown.length > 0);
  kept.reset();
  kept.source(['ana', 'bo', 'al'], matchQuery, (items) => Array.from(items));
  await settle();
  assert.deepEqual(shown, [['ana'], undefined]);
});
