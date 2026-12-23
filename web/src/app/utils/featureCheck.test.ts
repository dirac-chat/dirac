import assert from 'node:assert/strict';
import test, { TestContext } from 'node:test';
import { checkIndexedDBSupport } from './featureCheck';

/** A page whose storage answers each open as `answer` says, or has none. */
const page = (t: TestContext, answer?: 'success' | 'error' | 'throws') => {
  const globals = globalThis as { indexedDB?: unknown };
  const before = globals.indexedDB;
  t.after(() => {
    if (before === undefined) delete globals.indexedDB;
    else globals.indexedDB = before;
  });
  const opened: string[] = [];
  const deleted: string[] = [];
  /** A request that tells its listeners and its handlers of `type`. */
  const request = (type: string) => {
    const made = Object.assign(new EventTarget(), { result: { close: () => undefined } });
    setTimeout(() => {
      const event = new Event(type);
      made.dispatchEvent(event);
      (made as unknown as Record<string, ((e: Event) => void) | undefined>)[`on${type}`]?.(event);
    }, 0);
    return made;
  };
  if (!answer) delete globals.indexedDB;
  else {
    globals.indexedDB = {
      open: (name: string) => {
        opened.push(name);
        if (answer === 'throws') throw new Error('refused');
        return request(answer);
      },
      deleteDatabase: (name: string) => {
        deleted.push(name);
        return request('success');
      },
    };
  }
  return { opened, deleted };
};

const later = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 5);
  });

test('storage that opens is there, and what was made to find out is deleted', async (t) => {
  const { opened, deleted } = page(t, 'success');
  assert.equal(await checkIndexedDBSupport(), true);
  await later();
  assert.equal(opened.length, 1);
  assert.deepEqual(deleted, opened);
});

test('what was opened is closed before it is deleted, or it would stay', async (t) => {
  page(t, 'success');
  const storage = (globalThis as unknown as { indexedDB: Record<string, unknown> }).indexedDB;
  const done: string[] = [];
  const opening = { result: { close: () => done.push('closed') }, onsuccess: () => undefined };
  storage.open = () => {
    setTimeout(() => opening.onsuccess(), 0);
    return opening;
  };
  storage.deleteDatabase = () => done.push('deleted');
  assert.equal(await checkIndexedDBSupport(), true);
  await later();
  assert.deepEqual(done, ['closed', 'deleted']);
});

test('storage that refuses to open is not there', async (t) => {
  page(t, 'error');
  assert.equal(await checkIndexedDBSupport(), false);
});

test('storage that throws is not there', async (t) => {
  page(t, 'throws');
  assert.equal(await checkIndexedDBSupport(), false);
});

test('a page that has no storage at all is told so', async (t) => {
  page(t);
  assert.equal(await checkIndexedDBSupport(), false);
});
