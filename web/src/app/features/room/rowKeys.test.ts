import test from 'node:test';
import assert from 'node:assert/strict';
import { RowKeys } from './rowKeys';

test('a row is known by its event, whatever its item is called', () => {
  const keys = new RowKeys();
  assert.equal(keys.of({ id: '7', eventId: '$a' }), '$a');
  assert.equal(keys.of({ id: '2', eventId: '$a' }), '$a');
});

test('a message being sent keeps its key once it is sent', () => {
  const keys = new RowKeys();
  assert.equal(keys.of({ id: '9' }), '9');
  assert.equal(keys.of({ id: '9' }), '9');
  assert.equal(keys.of({ id: '9', eventId: '$sent' }), '9');
  // The timeline is made again: another item, the same row.
  assert.equal(keys.of({ id: '3', eventId: '$sent' }), '9');
});

test('a group of pictures keeps its row when pictures leave it', () => {
  const keys = new RowKeys();
  const [a, b, c] = ['$a', '$b', '$c'].map((eventId, id) => ({ id: `${id}`, eventId }));
  assert.deepEqual(keys.ofRows([{ item: a }]), ['$a']);
  assert.deepEqual(keys.ofRows([{ item: a, images: [a, b, c] }]), ['$a']);
  assert.deepEqual(keys.ofRows([{ item: b, images: [b, c] }]), ['$a']);
  // The first one still says that it was deleted.
  assert.deepEqual(keys.ofRows([{ item: a }, { item: b, images: [b, c] }]), ['$a again', '$a']);
  assert.deepEqual(keys.ofRows([{ item: a }, { item: c }]), ['$a again', '$a']);
  assert.deepEqual(keys.ofRows([{ item: c }]), ['$a']);
  // The middle one deleted: two rows.
  const others = new RowKeys();
  others.ofRows([{ item: a, images: [a, b, c] }]);
  assert.deepEqual(others.ofRows([{ item: a }, { item: c }]), ['$a', '$c']);
});

test('no two rows get one key when item IDs are given out again', () => {
  const keys = new RowKeys();
  keys.of({ id: '9' });
  keys.of({ id: '9', eventId: '$sent' });
  assert.equal(keys.of({ id: '9', eventId: '$other' }), '$other');
});
