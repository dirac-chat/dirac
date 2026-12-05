import assert from 'node:assert/strict';
import test from 'node:test';
import { nextNotificationCursor } from './pagination';

test('inbox pagination only follows a new nonempty cursor', () => {
  const used = ['', 'older', 'oldest'];
  assert.equal(nextNotificationCursor('earlier', used), 'earlier');
  assert.equal(nextNotificationCursor(undefined, used), undefined);
  assert.equal(nextNotificationCursor('', used), undefined);
  assert.equal(nextNotificationCursor('oldest', used), undefined);
  assert.equal(nextNotificationCursor('older', used), undefined);
});
