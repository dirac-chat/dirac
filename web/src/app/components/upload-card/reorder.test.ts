import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStore } from 'jotai';
import { createListAtom } from '../../state/list';
import { UPLOAD_ITEM_DRAG_TYPE, isUploadItemDragData, reorderIndex } from './reorder';

/** The list after its item at `from` is dropped on an edge of the one at `to`. */
const dropped = (from: number, to: number, edge: 'top' | 'bottom' | null) => {
  const store = createStore();
  const list = createListAtom<string>();
  store.set(list, { type: 'PUT', item: ['a', 'b', 'c', 'd'] });
  const moved = store.get(list)[from];
  store.set(list, {
    type: 'MOVE',
    match: (item) => item === moved,
    index: reorderIndex(from, to, edge),
  });
  return store.get(list).join('');
};

test('a file lands where the line showed, moved down or up', () => {
  assert.equal(dropped(0, 2, 'top'), 'bacd');
  assert.equal(dropped(0, 2, 'bottom'), 'bcad');
  assert.equal(dropped(0, 3, 'bottom'), 'bcda');
  assert.equal(dropped(3, 1, 'top'), 'adbc');
  assert.equal(dropped(3, 1, 'bottom'), 'abdc');
  assert.equal(dropped(3, 0, 'top'), 'dabc');
});

test('dropped where it was, a file stays', () => {
  assert.equal(dropped(1, 1, 'top'), 'abcd');
  assert.equal(dropped(1, 1, 'bottom'), 'abcd');
  assert.equal(dropped(1, 0, 'bottom'), 'abcd');
  assert.equal(dropped(1, 2, 'top'), 'abcd');
  // Without an edge it takes the place of the one it was dropped on.
  assert.equal(dropped(2, 0, null), 'cabd');
});

test('only a file of the board counts as one', () => {
  const data = { type: UPLOAD_ITEM_DRAG_TYPE, itemId: 'one', index: 0 };
  assert.ok(isUploadItemDragData(data));
  assert.ok(!isUploadItemDragData({ ...data, type: 'space' }));
  assert.ok(!isUploadItemDragData({ ...data, itemId: undefined }));
  assert.ok(!isUploadItemDragData({ ...data, index: '0' }));
});
