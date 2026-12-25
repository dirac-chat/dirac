import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkerTabs } from './workerTabs';

/** The browser's locks, as a worker asks for those its tabs hold. */
const tabLocks = () => {
  const waiting: Array<[string, () => void]> = [];
  const locks = {
    request: (name: string, granted: () => void) => {
      waiting.push([name, granted]);
      return Promise.resolve();
    },
  } as unknown as LockManager;
  return {
    locks,
    /** The tab is gone: who waits for its lock gets it, in turn. */
    gone: (name: string) =>
      waiting.filter(([asked]) => asked === name).forEach(([, granted]) => granted()),
  };
};

test('a tab that attaches again on another port is one tab still', () => {
  const { locks, gone } = tabLocks();
  const tabs = new WorkerTabs(locks);
  const ports = new Set<string>();
  const left: string[] = [];
  const attach = (lock: string, port: string) => {
    ports.add(port);
    tabs.attach(lock, () => {
      ports.delete(port);
      left.push(port);
    });
  };
  attach('tab-one', 'first');
  attach('tab-one', 'second');
  assert.deepEqual([...ports], ['second']);
  attach('tab-two', 'other');
  assert.deepEqual([...ports], ['second', 'other']);

  gone('tab-one');
  assert.deepEqual([...ports], ['other']);
  assert.deepEqual(left, ['first', 'second'], 'each left once');
  gone('tab-two');
  assert.equal(ports.size, 0);
});
