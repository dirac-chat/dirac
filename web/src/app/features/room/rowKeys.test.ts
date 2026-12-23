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

test('no two rows get one key when item IDs are given out again', () => {
  const keys = new RowKeys();
  keys.of({ id: '9' });
  keys.of({ id: '9', eventId: '$sent' });
  assert.equal(keys.of({ id: '9', eventId: '$other' }), '$other');
});
