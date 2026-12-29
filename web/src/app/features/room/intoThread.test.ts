import assert from 'node:assert/strict';
import test from 'node:test';
import { asksIntoThread, INTO_THREAD, threadShown } from './intoThread';

test('only the state given with an address asks for the thread', () => {
  assert.equal(asksIntoThread(INTO_THREAD), true);
  [null, undefined, {}, 'intoThread', { intoThread: 'yes' }].forEach((state) =>
    assert.equal(asksIntoThread(state), false)
  );
});

test('the thread shown is that of the message in the address', () => {
  const at = (pathname: string, search = '?thread=%24root&search=1') => ({ pathname, search });
  assert.equal(threadShown(at('/home/!room:example.org/$root'), '$root'), '$root');
  assert.equal(threadShown(at('/home/!room:example.org/%24root/'), '$root'), '$root');
  assert.equal(threadShown(at('/home/!room:example.org/$other'), '$root'), undefined);
  assert.equal(threadShown(at('/home/!room:example.org/$root', '?search=1'), '$root'), undefined);
});
