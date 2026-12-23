import test from 'node:test';
import assert from 'node:assert/strict';
import type { ResultItem } from '../../message-search/useMessageSearch';
import type { MergeRow } from './mergeSearch';
import {
  ResultStore,
  dropStores,
  lastShownStore,
  rowKey,
  showStore,
  storeFor,
} from './resultStore';

const item = (id: string, ts: number, body?: string, replaces?: string): ResultItem =>
  ({
    rank: 0,
    event: {
      event_id: id,
      origin_server_ts: ts,
      content: replaces
        ? { body: body ?? id, 'm.relates_to': { rel_type: 'm.replace', event_id: replaces } }
        : { body: body ?? id },
    },
    context: {},
  } as unknown as ResultItem);
const row = (roomId: string, id: string, ts: number, side?: number, body?: string): MergeRow => ({
  roomId,
  item: item(id, ts, body ?? id),
  side: side ?? 0,
});
const ids = (store: ResultStore) => store.rows.map((r) => r.key);

// Every way an answer can come: in any order, again, in part, empty, or not
// at all. None of them takes a row out.
const answers: Array<[string, MergeRow[]]> = [
  ['first page', [row('!a', '$5', 5), row('!b', '$4', 4, 1)]],
  ['second page', [row('!a', '$3', 3), row('!b', '$2', 2, 1)]],
  ['the first page again, read anew', [row('!a', '$5', 5), row('!b', '$4', 4, 1)]],
  ['an empty answer (a refresh that found nothing yet)', []],
  ['one side only', [row('!b', '$4', 4, 1)]],
  ['a new message', [row('!a', '$9', 9)]],
  ['an edit of a row', [row('!a', '$3', 3, 0, 'edited')]],
];

const permutations = <T>(list: T[]): T[][] =>
  list.length <= 1
    ? [list]
    : list.flatMap((first, index) =>
        permutations([...list.slice(0, index), ...list.slice(index + 1)]).map((rest) => [
          first,
          ...rest,
        ])
      );

test('in every order answers come, no row shown is ever taken out, and order holds', () => {
  permutations(answers.slice(0, 6)).forEach((order) => {
    const store = new ResultStore('q', 'newest');
    let shown: string[] = [];
    order.forEach(([name, rows]) => {
      store.merge(rows);
      const now = ids(store);
      shown.forEach((id) =>
        assert.ok(now.includes(id), `${id} went after "${name}" in ${order.map((o) => o[0])}`)
      );
      // Rows already shown keep their order among themselves.
      const kept = now.filter((id) => shown.includes(id));
      assert.deepEqual(kept, shown);
      shown = now;
    });
    assert.deepEqual(ids(store), ['$9', '$5', '$4', '$3', '$2']);
  });
});

test('a row comes in where its time puts it, and stays there when updated', () => {
  const store = new ResultStore('q', 'newest');
  store.merge([row('!a', '$5', 5), row('!a', '$1', 1)]);
  store.merge([row('!b', '$3', 3, 1)]);
  assert.deepEqual(ids(store), ['$5', '$3', '$1']);
  const before = store.rows[1];
  store.merge([row('!b', '$3', 3, 1, 'edited')]);
  assert.deepEqual(ids(store), ['$5', '$3', '$1']);
  assert.notEqual(store.rows[1], before);
  assert.equal((store.rows[1].item.event.content as { body: string }).body, 'edited');
  // An answer merged before, merged again, does not put its words back.
  const older = row('!a', '$5', 5, 0, 'first');
  const store2 = new ResultStore('q', 'newest');
  store2.merge([older]);
  store2.merge([row('!a', '$5', 5, 0, 'reread')]);
  store2.merge([older]);
  assert.equal((store2.rows[0].item.event.content as { body: string }).body, 'reread');
});

test('oldest first and by relevance keep their own order', () => {
  const oldest = new ResultStore('q', 'oldest');
  oldest.merge([row('!a', '$5', 5), row('!a', '$1', 1)]);
  oldest.merge([row('!a', '$3', 3)]);
  assert.deepEqual(ids(oldest), ['$1', '$3', '$5']);
  // By relevance: one from each search in turn, the slower one's rows put
  // in their turn as they come.
  const rank = new ResultStore('q', 'rank');
  rank.merge([
    { ...row('!a', '$1', 1), place: 0 },
    { ...row('!a', '$5', 5), place: 1 },
  ]);
  assert.deepEqual(ids(rank), ['$1', '$5']);
  rank.merge([
    { ...row('!b', '$9', 9, 1), place: 0 },
    { ...row('!b', '$8', 8, 1), place: 1 },
  ]);
  assert.deepEqual(ids(rank), ['$1', '$9', '$5', '$8']);
});

test('the slower search never holds the list back: its rows go in where their time puts them', () => {
  const store = new ResultStore('q', 'newest');
  // This device's index answers first.
  store.merge([row('!v', '$6', 6), row('!v', '$2', 2)]);
  assert.deepEqual(ids(store), ['$6', '$2']);
  // The homeserver, seconds later: newer, between and older rows.
  store.merge([row('!q', '$9', 9, 1), row('!q', '$4', 4, 1), row('!q', '$1', 1, 1)]);
  assert.deepEqual(ids(store), ['$9', '$6', '$4', '$2', '$1']);
});

test('an edit found stands for the message it edits', () => {
  const store = new ResultStore('q', 'newest');
  store.merge([row('!a', '$m', 5)]);
  store.merge([{ roomId: '!a', item: item('$edit', 5, 'new', '$m'), side: 1 }]);
  assert.equal(store.size, 1);
  assert.equal(rowKey(store.rows[0].item), '$m');
});

test('only a deletion and a room left take rows out', () => {
  const store = new ResultStore('q', 'newest');
  store.merge([row('!a', '$3', 3), row('!b', '$2', 2), row('!a', '$1', 1)]);
  store.redact('$3');
  assert.deepEqual(ids(store), ['$2', '$1']);
  store.leaveRoom('!a');
  assert.deepEqual(ids(store), ['$2']);
  // Answers read before the deletion or the leave do not bring them back.
  store.merge([row('!a', '$3', 3), row('!b', '$2', 2), row('!a', '$1', 1)]);
  assert.deepEqual(ids(store), ['$2']);
  store.redact('$unknown');
  store.leaveRoom('!unknown');
  assert.deepEqual(ids(store), ['$2']);
});

test('a room joined again brings its rows again, but none deleted', () => {
  const store = new ResultStore('q', 'newest');
  const rows = [row('!a', '$3', 3), row('!b', '$2', 2), row('!a', '$1', 1)];
  store.merge(rows);
  store.redact('$3');
  store.leaveRoom('!a');
  store.rejoin(() => false);
  store.merge(rows);
  assert.deepEqual(ids(store), ['$2']);
  store.rejoin((roomId) => roomId === '!a');
  store.merge(rows);
  assert.deepEqual(ids(store), ['$2', '$1']);
});

test('the store offers no way to empty or replace its rows', () => {
  const methods = Object.getOwnPropertyNames(ResultStore.prototype).filter(
    (name) => name !== 'constructor'
  );
  const removing = methods.filter((name) =>
    /clear|reset|set[A-Z]|replace|remove|delete/.test(name)
  );
  assert.deepEqual(removing, []);
  const store = new ResultStore('q', 'newest');
  store.merge([row('!a', '$1', 1)]);
  assert.throws(() => {
    (store.rows as unknown as MergeRow[]).length = 0;
  });
  assert.equal(store.size, 1);
});

test('what a search said of itself holds through answers read anew', () => {
  const store = new ResultStore('q', 'newest');
  assert.equal(store.answered, false);
  store.answer(0, { more: true, filling: false });
  assert.equal(store.more, true);
  store.answer(0, { more: false, filling: false });
  assert.equal(store.more, false);
  // The index's state moved: its first page again says more.
  store.answer(0, { more: true, filling: false });
  assert.equal(store.more, false);
  store.answer(0, { more: false, filling: true });
  assert.equal(store.more, true);
  assert.equal(store.filling, true);
});

test('a store with nothing yet is not shown over the list before it', () => {
  const store = new ResultStore('q', 'newest');
  assert.equal(store.answered, false);
  store.merge([]);
  assert.equal(store.answered, false);
  store.settle();
  assert.equal(store.answered, true);
  const other = new ResultStore('r', 'newest');
  other.merge([row('!a', '$1', 1)]);
  assert.equal(other.answered, true);
});

test('changes up to which an answer checked its rows are taken once, and lower what was followed', () => {
  const store = new ResultStore('q', 'newest');
  store.follow('!a', 9);
  const page = {};
  store.checkedUpTo(page, { '!a': 4 });
  assert.equal(store.followed('!a'), 4);
  store.follow('!a', 9);
  store.checkedUpTo(page, { '!a': 4 });
  assert.equal(store.followed('!a'), 9);
  // A change stream opened again counts from 0.
  store.follow('!a', 2);
  assert.equal(store.followed('!a'), 2);
});

test('a version rises and listeners hear of every change', () => {
  const store = new ResultStore('q', 'newest');
  let heard = 0;
  const stop = store.subscribe(() => {
    heard += 1;
  });
  const one = row('!a', '$1', 1);
  store.merge([one]);
  // The same answer again changes nothing.
  store.merge([one]);
  store.redact('$1');
  stop();
  store.merge([row('!a', '$2', 2)]);
  assert.equal(heard, 2);
  assert.equal(store.version, 3);
  assert.equal(store.size, 1);
});

test('a query keeps its store; a list remembers the store it showed', () => {
  const a = storeFor('@a:x\ns\nquery', 'newest');
  assert.equal(storeFor('@a:x\ns\nquery', 'newest'), a);
  showStore('@a:x\ns\npage', a);
  assert.equal(lastShownStore('@a:x\ns\npage'), a);
  dropStores('@a:x');
  assert.equal(lastShownStore('@a:x\ns\npage'), undefined);
  assert.notEqual(storeFor('@a:x\ns\nquery', 'newest'), a);
});
