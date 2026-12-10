import test from 'node:test';
import assert from 'node:assert/strict';
import { NOTICE_AFTER_MS, noticeAfter } from './startWaitNotice';

test('a start that waits on the keyring says why after a moment, and only then', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const seen: string[] = [];
  const quick = noticeAfter(
    () => seen.push('quick shown'),
    () => seen.push('quick hidden')
  );
  t.mock.timers.tick(NOTICE_AFTER_MS - 1);
  quick();
  t.mock.timers.tick(NOTICE_AFTER_MS);
  assert.equal(seen.length, 0, 'a quick start shows nothing');

  const slow = noticeAfter(
    () => seen.push('slow shown'),
    () => seen.push('slow hidden')
  );
  t.mock.timers.tick(NOTICE_AFTER_MS);
  assert.deepEqual(seen, ['slow shown']);
  slow();
  assert.deepEqual(seen, ['slow shown', 'slow hidden']);
});
