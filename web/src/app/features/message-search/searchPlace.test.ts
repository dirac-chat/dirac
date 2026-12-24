import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dropPlaces,
  keepPlace,
  newSearchStart,
  placeKey,
  placeOf,
  searchStart,
  shouldAutoFocusSearch,
  takeSearchStart,
  withCursor,
} from './searchPlace';

test('a search is named by its address without the cursor', () => {
  const a = placeKey('@a:x', 's1', '/home/search/', new URLSearchParams('term=anchor&at=$1'));
  const b = placeKey('@a:x', 's1', '/home/search/', new URLSearchParams('at=$2&term=anchor'));
  assert.equal(a, b);
  assert.notEqual(a, placeKey('@a:x', 's2', '/home/search/', new URLSearchParams('term=anchor')));
  assert.notEqual(a, placeKey('@a:x', 's1', '/home/search/', new URLSearchParams('term=rope')));
});

test('the last few places are kept, the older let go, and an account takes its own away', () => {
  const released: number[] = [];
  for (let i = 0; i < 7; i += 1) {
    keepPlace(`@a:x\ns\n/p\n${i}`, {
      scrollTop: i,
      measurements: [],
      release: () => released.push(i),
    });
  }
  assert.deepEqual(released, [0, 1]);
  assert.equal(placeOf('@a:x\ns\n/p\n0'), undefined);
  assert.equal(placeOf('@a:x\ns\n/p\n6')?.scrollTop, 6);
  keepPlace('@b:x\ns\n/p\n0', { scrollTop: 9, measurements: [] });
  dropPlaces('@a:x');
  assert.deepEqual(released, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(placeOf('@b:x\ns\n/p\n0')?.scrollTop, 9);
});

test('only the cursor changes in the address', () => {
  assert.equal(
    withCursor('https://app.test/#/home/search/?rooms=!a:x.org&term=a%20b', '$e1'),
    'https://app.test/#/home/search/?rooms=!a:x.org&term=a%20b&at=%24e1'
  );
  assert.equal(
    withCursor('https://app.test/#/home/search/?at=%24e1&rooms=!a:x.org', '$e2'),
    'https://app.test/#/home/search/?rooms=!a:x.org&at=%24e2'
  );
  assert.equal(
    withCursor('https://app.test/#/home/search/', '$e3'),
    'https://app.test/#/home/search/?at=%24e3'
  );
});

test('the cursor goes into the address, in the hash or the search', () => {
  assert.equal(
    withCursor('https://app.test/#/home/search/?term=anchor', '$e1'),
    'https://app.test/#/home/search/?term=anchor&at=%24e1'
  );
  assert.equal(
    withCursor('https://app.test/#/home/search/?term=anchor&at=%24e1', undefined),
    'https://app.test/#/home/search/?term=anchor'
  );
  assert.equal(
    withCursor('https://app.test/home/search/?term=anchor', '$e2'),
    'https://app.test/home/search/?term=anchor&at=%24e2'
  );
});

test('the search box takes focus only on a fresh search without results or a saved place', () => {
  assert.equal(shouldAutoFocusSearch({ hasFilters: false, restored: false }), true);
  assert.equal(
    shouldAutoFocusSearch({ term: 'anchor', hasFilters: false, restored: false }),
    false
  );
  assert.equal(shouldAutoFocusSearch({ hasFilters: true, restored: false }), false);
  assert.equal(shouldAutoFocusSearch({ hasFilters: false, restored: true }), false);
  assert.equal(shouldAutoFocusSearch({ hasFilters: false, restored: false, cursor: '$e1' }), false);
});

test('a search started counts once, and only in the run it was started in', () => {
  const first = searchStart();
  const ask = newSearchStart(first);
  assert.equal(typeof ask, 'number');
  // Until a list takes it, however often it is looked at.
  assert.equal(newSearchStart(first), ask);
  takeSearchStart(ask!);
  assert.equal(newSearchStart(first), undefined, 'the way back to its entry is no new start');
  const second = searchStart();
  assert.ok(newSearchStart(second)! > ask!);
  const { run, ask: next } = second.searchStart;
  assert.equal(newSearchStart({ searchStart: { run: `${run}-before`, ask: next } }), undefined);
  [undefined, null, {}, 'state', { searchStart: {} }].forEach((state) =>
    assert.equal(newSearchStart(state), undefined)
  );
});
