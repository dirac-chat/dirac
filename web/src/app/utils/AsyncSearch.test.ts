import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncSearch, KeptSearch, matchQuery, normalize } from './AsyncSearch';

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

test('a list is searched without regard to case, spaces or the form of letters', () => {
  assert.equal(normalize('Ann  Lee\n'), 'annlee');
  // Full-width letters, ligatures and combined accents.
  assert.equal(normalize('\uFF21\uFF22'), 'ab');
  assert.equal(normalize('\uFB01n'), 'fin');
  assert.equal(normalize('e\u0301'), '\u00E9');
  assert.equal(normalize(''), '');
  assert.equal(normalize(' \t '), '');
});

test('the four letters i of Turkish are one, however they are typed', () => {
  // With and without a dot, large and small; and a large one's dot by itself.
  const names = ['\u0130stanbul', 'I\u0307STANBUL', 'istanbul', 'Istanbul', '\u0131stanbul'];
  names.forEach((name) => {
    assert.equal(normalize(name), 'istanbul', name);
    assert.equal(normalize(name, { normalizeUnicode: false }), 'istanbul', name);
    names.forEach((query) => assert.ok(matchQuery(normalize(name), normalize(query))));
    // A name another program put in lower case.
    assert.equal(normalize(name.toLowerCase()), 'istanbul', name);
    assert.equal(normalize(name.toLocaleLowerCase('tr')), 'istanbul', name);
    assert.equal(normalize(name.toLocaleUpperCase('tr')), 'istanbul', name);
  });
  assert.equal(normalize('DI\u015EARI'), normalize('d\u0131\u015Far\u0131'));
  assert.equal(normalize('\u0130', { caseSensitive: true }), '\u0130');
  // Other accents stay.
  assert.notEqual(normalize('\u00EE'), 'i');
});

test('what is ignored in a search can be chosen', () => {
  assert.equal(normalize('Ann  Lee', { ignoreWhitespace: false }), 'ann  lee');
  assert.equal(normalize('Ann Lee', { caseSensitive: true }), 'AnnLee');
  assert.equal(normalize('\uFF21e\u0301', { normalizeUnicode: false }), '\uFF41\u00E9');
  // Options left out are as if none were given.
  assert.equal(normalize('Ann Lee', {}), normalize('Ann Lee'));
});

test('a query matches the start of a text, or any place where that is asked for', () => {
  assert.equal(matchQuery('hannah', 'han'), true);
  assert.equal(matchQuery('hannah', 'ann'), false);
  assert.equal(matchQuery('hannah', 'ann', {}), false);
  assert.equal(matchQuery('hannah', 'ann', { contain: true }), true);
  assert.equal(matchQuery('hannah', 'anne', { contain: true }), false);
  assert.equal(matchQuery('hannah', ''), true);
});

test('a short list is answered at once, in its own order, with the query', () => {
  const answers: unknown[] = [];
  const list = ['bo', 'anton', 'ana'];
  const [search] = AsyncSearch(list, matchQuery, (items, query) => answers.push([items, query]));
  search('an');
  assert.deepEqual(answers, [[['anton', 'ana'], 'an']]);
  search('x');
  assert.deepEqual(answers[1], [[], 'x']);
  assert.deepEqual(list, ['bo', 'anton', 'ana']);
});

test('an empty query finds nothing, and asks about no item', () => {
  const answers: unknown[] = [];
  const [search] = AsyncSearch(['ana'], assert.fail, (items, query) =>
    answers.push([items, query])
  );
  search('');
  assert.deepEqual(answers, [[[], '']]);
});

test('a search stops at its limit', () => {
  const list = Array.from({ length: 50 }, (_, i) => `a${i}`);
  const answers: string[][] = [];
  let asked = 0;
  const [search] = AsyncSearch(
    list,
    (item, query) => {
      asked += 1;
      return matchQuery(item, query);
    },
    (items) => answers.push(items),
    { limit: 3 }
  );
  search('a');
  assert.deepEqual(answers, [['a0', 'a1', 'a2']]);
  assert.equal(asked, 3);
});

test('a new query takes the place of the one still running', async () => {
  const list = Array.from({ length: 200 }, (_, i) => `a${i}`);
  const answers: [number, string][] = [];
  const [search] = AsyncSearch(list, slowMatch, (items, query) =>
    answers.push([items.length, query])
  );
  search('a');
  search('a1');
  await until(() => answers.length > 0);
  await settle();
  assert.deepEqual(answers, [[111, 'a1']]);
});

test('a long search lets the page work in between', async () => {
  const list = Array.from({ length: 300 }, (_, i) => `a${i}`);
  let answered = false;
  let turns = 0;
  const [search] = AsyncSearch(list, slowMatch, () => {
    answered = true;
  });
  const began = performance.now();
  search('a');
  // 60 ms of work: the call itself does only a first part of it.
  assert.ok(performance.now() - began < 40);
  assert.equal(answered, false);
  await until(() => {
    turns += 1;
    return answered;
  });
  assert.ok(turns > 1);
});

test('a search that is stopped never answers, and the next one does', async () => {
  const list = Array.from({ length: 200 }, (_, i) => `a${i}`);
  const answers: string[] = [];
  const [search, terminate] = AsyncSearch(list, slowMatch, (_, query) => answers.push(query));
  terminate();
  search('a');
  terminate();
  await settle();
  await settle();
  assert.deepEqual(answers, []);
  search('a19');
  await until(() => answers.length > 0);
  assert.deepEqual(answers, ['a19']);
});

test('a kept search that is stopped or reset midway shows nothing late', async () => {
  const list = Array.from({ length: 200 }, (_, i) => `a${i}`);
  const shown: (string[] | undefined)[] = [];
  const kept = new KeptSearch<string, string[]>((result) => shown.push(result));
  // Neither needs a list.
  kept.stop();
  kept.reset();
  assert.deepEqual(shown, [undefined]);
  kept.source(list, slowMatch, (items) => items);
  kept.search('a');
  kept.stop();
  await settle();
  await settle();
  assert.deepEqual(shown, [undefined]);
  kept.search('a');
  kept.reset();
  await settle();
  await settle();
  assert.deepEqual(shown, [undefined, undefined]);
});

test('awkward names take no longer than others of their length', () => {
  const size = 64 * 1024;
  const start = performance.now();
  // Blanks, the letter that becomes eighteen, and accents that must change
  // places, some of which only become accents.
  [' ', ' a', 'e\u0301', '\uFDFA', '\uFF21', '\u0301\u0316', '\u0301\uFF9E'].forEach((part) => {
    const text = normalize(part.repeat(size));
    matchQuery(text, 'query', { contain: true });
  });
  assert.ok(performance.now() - start < 1000);
  // As many accents as any language puts on a letter are all compared.
  const accents = `a${'\u0301'.repeat(29)}`;
  assert.equal(normalize(`${accents}b`), `${accents}b`.normalize('NFKC'));
});

test('a list replaced while it is searched is not answered for', async () => {
  const shown: unknown[] = [];
  const kept = new KeptSearch<string, unknown>((result) => shown.push(result));
  const toResult = (items: string[], query: string) => [items.length, query];
  kept.source(
    Array.from({ length: 200 }, (_, i) => `a${i}`),
    slowMatch,
    toResult
  );
  kept.search('a');
  kept.source(['ab', 'b'], matchQuery, toResult);
  await settle();
  await settle();
  assert.deepEqual(shown, [[1, 'a']]);
});
