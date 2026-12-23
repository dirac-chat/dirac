import test from 'node:test';
import assert from 'node:assert/strict';
import { FILTER_PARAMS } from '../../message-search/filterValues';
import {
  SIDE_SEARCH_MIN,
  addressParams,
  chipsFitting,
  coverRoom,
  fullPageSearch,
  searchScopeId,
  sideSearchCarried,
  sideSearchFits,
  sideSearchId,
  sideSearchKept,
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
  assert.equal(chipsFitting(540), 2);
  assert.equal(chipsFitting(380), 1);
  assert.equal(chipsFitting(320), 0);
});

test('a new address within the open room keeps its search, at the cursor the page has now', () => {
  const isRoom = (idOrAlias: string) => idOrAlias === '!deck:example.org';
  const query = '?search=1&mode=encrypted&term=lantern&thread=%24root&filters=1&at=%24row';
  const kept = '?search=1&mode=encrypted&term=lantern&at=%24row';
  const room = '/home/!deck%3Aexample.org/%24event/';
  // The router in the hash, and in the path.
  assert.equal(sideSearchKept(`https://app.example.org/#${room}${query}`, isRoom), kept);
  assert.equal(sideSearchKept(`https://app.example.org${room}${query}`, isRoom), kept);
  // Another room, no search open, or one that was closed.
  const other = '/home/!cabin%3Aexample.org/';
  assert.equal(sideSearchKept(`https://app.example.org/#${other}${query}`, isRoom), '');
  assert.equal(sideSearchKept(`https://app.example.org/#${room}`, isRoom), '');
  assert.equal(sideSearchKept(`https://app.example.org/#${room}?thread=%24root`, isRoom), '');
  assert.equal(sideSearchKept('https://app.example.org/#/home/%/?search=1', isRoom), '');
});

test('the bar follows the search, not the rest of the address', () => {
  const id = sideSearchId('?search=1&mode=encrypted&term=lantern');
  assert.equal(sideSearchId('?thread=%24root&mode=encrypted&search=1&term=lantern&at=%24row'), id);
  assert.notEqual(sideSearchId('?search=1&mode=encrypted&term=oil'), id);
  assert.notEqual(sideSearchId('?search=1&mode=encrypted&term=lantern&has=url'), id);
  assert.equal(sideSearchId('?thread=%24root'), '');
});

test('a list of results is the same one while a thread opens beside it', () => {
  const id = searchScopeId('search=1&mode=encrypted&term=lantern&rooms=%21a&has=url');
  assert.equal(
    searchScopeId('thread=%24root&via=example.org&has=url&rooms=%21a&search=1&at=%24row'),
    id
  );
  // Every filter is part of the query.
  ['rooms', 'global', ...FILTER_PARAMS].forEach((key) => {
    assert.notEqual(searchScopeId(`search=1&${key}=x`), searchScopeId('search=1'), key);
  });
});

test('mentions and pins beside the room stay for a jump within it, a page over it does not', () => {
  const isRoom = (idOrAlias: string) => idOrAlias === '!deck:example.org';
  const room = 'https://app.example.org/#/home/!deck%3Aexample.org/';
  assert.equal(
    sideSearchKept(`${room}?beside=mentions&thread=%24root`, isRoom),
    '?beside=mentions'
  );
  // Over a search, both stay.
  const both = '?beside=pins&search=1&mode=encrypted&term=lantern&at=%24row';
  assert.equal(sideSearchKept(`${room}${both}`, isRoom), both);
  assert.equal(sideSearchKept(`${room}?beside=else`, isRoom), '');
  const uncover = coverRoom();
  assert.equal(sideSearchKept(`${room}?beside=mentions`, isRoom), '');
  uncover();
  assert.equal(sideSearchKept(`${room}?beside=mentions`, isRoom), '?beside=mentions');
});

test('mentions and pins are no part of the search they lie over', () => {
  const search = '?search=1&mode=encrypted&term=lantern&rooms=%21a';
  assert.equal(sideSearchId(`${search}&beside=mentions`), sideSearchId(search));
  assert.equal(searchScopeId(`${search}&beside=pins`), searchScopeId(search));
  assert.equal(sideSearchId('?beside=mentions'), '');
  const params = new URLSearchParams(`${search}&beside=pins`);
  assert.equal(fullPageSearch(params), 'mode=encrypted&term=lantern&rooms=%21a');
  assert.equal(withoutSideSearch(params).toString(), '');
});

test('the address is read from the hash or the path', () => {
  assert.equal(addressParams('https://app.example.org/#/home/a/?at=%24b').get('at'), '$b');
  assert.equal(addressParams('https://app.example.org/home/a/?at=%24b').get('at'), '$b');
  assert.equal(addressParams('https://app.example.org/#/home/a/').toString(), '');
});
