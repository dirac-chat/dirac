import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SIDE_SEARCH_MIN,
  chipsFitting,
  fullPageSearch,
  sideSearchCarried,
  sideSearchFits,
  withoutSideSearch,
} from './sideSearch';

test('the room keeps its own address when the column closes', () => {
  const params = new URLSearchParams(
    'thread=%24root&via=example.org&search=1&mode=unencrypted&term=lantern&at=%24row'
  );
  assert.equal(withoutSideSearch(params).toString(), 'thread=%24root&via=example.org');
});

test('a result opened carries the search, not the thread or servers, with its row as the cursor', () => {
  assert.equal(
    sideSearchCarried(
      '?thread=%24root&via=example.org&search=1&term=lantern&filters=1&at=%24old',
      '$new'
    ),
    '?search=1&term=lantern&at=%24new'
  );
  assert.equal(sideSearchCarried('?thread=%24root'), '');
});

test('the full page takes the same search without the column and the room', () => {
  const params = new URLSearchParams(
    'search=1&filters=1&thread=%24root&via=example.org&mode=encrypted&term=lantern&rooms=%21a'
  );
  assert.equal(fullPageSearch(params), 'mode=encrypted&term=lantern&rooms=%21a');
});

test('the column fits from its least room on, and before the room is measured', () => {
  assert.equal(sideSearchFits(0), true);
  assert.equal(sideSearchFits(SIDE_SEARCH_MIN), true);
  assert.equal(sideSearchFits(SIDE_SEARCH_MIN - 1), false);
});

test('the search bar shows fewer chips as it narrows, none rather than stubs', () => {
  assert.equal(chipsFitting(0), 2);
  assert.equal(chipsFitting(380), 2);
  assert.equal(chipsFitting(290), 1);
  assert.equal(chipsFitting(220), 0);
});
