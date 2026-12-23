import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from 'jotai';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from './atomWithLocalStorage';

/** The page's storage and its window, as far as a page of one tab has them. */
const withPage = (t: TestContext, items: Record<string, string> = {}) => {
  const stored = new Map(Object.entries(items));
  const view = new EventTarget();
  const page = {
    stored,
    reads: 0,
    writes: 0,
    full: false,
    listeners: 0,
    /** Another tab wrote `value` under `key`, or removed it. */
    otherTab(key: string, value: string | null) {
      if (value === null) stored.delete(key);
      else stored.set(key, value);
      view.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: value }));
    },
  };
  const { addEventListener, removeEventListener } = view;
  Object.assign(view, {
    addEventListener(...args: Parameters<typeof addEventListener>) {
      page.listeners += 1;
      addEventListener.apply(view, args);
    },
    removeEventListener(...args: Parameters<typeof removeEventListener>) {
      page.listeners -= 1;
      removeEventListener.apply(view, args);
    },
  });
  const localStorage = {
    getItem: (key: string) => {
      page.reads += 1;
      return stored.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      page.writes += 1;
      if (page.full) throw new Error('the storage is full');
      stored.set(key, String(value));
    },
    removeItem: (key: string) => stored.delete(key),
  };
  Object.assign(view, { localStorage });
  const before = ['window', 'localStorage'].map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.defineProperty(globalThis, 'window', { configurable: true, value: view });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: localStorage });
  t.after(() =>
    before.forEach(([name, descriptor]) => {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    })
  );
  return page;
};

const wordsAtom = (key = 'words') =>
  atomWithLocalStorage<string[]>(
    key,
    (from) => getLocalStorageItem<string[]>(from, []),
    (to, value) => setLocalStorageItem(to, value)
  );

test('a key that was never stored reads as the very default given', (t) => {
  const page = withPage(t);
  const standard = { sound: true };
  assert.equal(getLocalStorageItem('prefs', standard), standard);
  assert.equal(getLocalStorageItem('prefs', undefined), undefined);
  assert.equal(page.writes, 0, 'reading a default does not store it');
});

test('what is stored is plain JSON, and reads back as it was', (t) => {
  const page = withPage(t);
  const values: [unknown, string][] = [
    [['a', 'b'], '["a","b"]'],
    [{ volume: 0.5, muted: false }, '{"volume":0.5,"muted":false}'],
    [[], '[]'],
    [false, 'false'],
    [0, '0'],
    ['', '""'],
    [null, 'null'],
  ];
  values.forEach(([value, text]) => {
    setLocalStorageItem('key', value);
    assert.equal(page.stored.get('key'), text);
    // A stored value that is empty or false is not taken for a missing one.
    assert.deepEqual(getLocalStorageItem<unknown>('key', 'the default'), value);
  });
});

test('a stored `undefined` reads as undefined, not as the default', (t) => {
  withPage(t, { old: 'undefined' });
  assert.equal(getLocalStorageItem<string | undefined>('old', 'the default'), undefined);
  setLocalStorageItem('new', undefined);
  assert.equal(getLocalStorageItem<string | undefined>('new', 'the default'), undefined);
});

test('text that is not JSON reads as the default and is left as it is', (t) => {
  const page = withPage(t);
  ['', '["a"', 'undefined ', '[object Object]', '@user:example.org'].forEach((text) => {
    page.stored.set('key', text);
    assert.equal(getLocalStorageItem('key', 'the default'), 'the default', JSON.stringify(text));
    assert.equal(page.stored.get('key'), text);
  });
});

test('a stored value of another shape is handed over as it is', (t) => {
  withPage(t, { key: '{"a":1}' });
  // Who reads it judges it: a default of another shape does not replace it.
  assert.deepEqual(getLocalStorageItem<unknown>('key', []), { a: 1 });
});

test('the stored value is there from the start, before anything subscribes', (t) => {
  const page = withPage(t, { words: '["a"]' });
  const words = wordsAtom();
  const store = createStore();
  assert.deepEqual(store.get(words), ['a']);
  assert.equal(store.get(words), store.get(words), 'one object until it changes');
  assert.equal(page.reads, 1, 'the storage is read once, not at every look');
  assert.equal(page.writes, 0);
  assert.equal(page.listeners, 0, 'nothing listens for an atom nobody shows');
});

test('the reader and the writer get the key, and the writer the value itself', (t) => {
  withPage(t);
  const calls: unknown[][] = [];
  const start = new Set(['a']);
  const kept = atomWithLocalStorage<Set<string>>(
    'kept@user:example.org',
    (key) => {
      calls.push(['read', key]);
      return start;
    },
    (key, value) => {
      calls.push(['write', key, value]);
    }
  );
  const store = createStore();
  assert.equal(store.get(kept), start);
  const next = new Set(['b']);
  store.set(kept, next);
  assert.equal(store.get(kept), next);
  assert.deepEqual(calls, [
    ['read', 'kept@user:example.org'],
    ['write', 'kept@user:example.org', next],
  ]);
  assert.equal(calls[1][2], next);
});

test('a write shows and is stored at once, and tells who shows it once', (t) => {
  const page = withPage(t, { words: '["a"]' });
  const words = wordsAtom();
  const store = createStore();
  const shown: string[][] = [];
  const stop = store.sub(words, () => shown.push(store.get(words)));
  store.set(words, ['a', 'b']);
  assert.deepEqual(store.get(words), ['a', 'b']);
  assert.equal(page.stored.get('words'), '["a","b"]');
  assert.deepEqual(shown, [['a', 'b']]);
  stop();
  // A later start of the app reads it.
  assert.deepEqual(createStore().get(wordsAtom()), ['a', 'b']);
});

test('a write the storage refuses still shows, and says so to who wrote', (t) => {
  const page = withPage(t, { words: '["a"]' });
  const words = wordsAtom();
  const store = createStore();
  let told = 0;
  const stop = store.sub(words, () => {
    told += 1;
  });
  page.full = true;
  assert.throws(() => store.set(words, ['b']), /the storage is full/);
  assert.deepEqual(store.get(words), ['b']);
  assert.equal(told, 1);
  assert.equal(page.stored.get('words'), '["a"]');
  stop();
});

test('what another tab stores shows here, and is not written back', (t) => {
  const page = withPage(t, { words: '["a"]' });
  const words = wordsAtom();
  const store = createStore();
  let told = 0;
  const stop = store.sub(words, () => {
    told += 1;
  });
  page.otherTab('words', '["a","b"]');
  assert.deepEqual(store.get(words), ['a', 'b']);
  assert.equal(told, 1);
  page.otherTab('words', null);
  assert.deepEqual(store.get(words), [], 'a value removed there is the default here');
  page.otherTab('words', '["c"');
  assert.deepEqual(store.get(words), []);
  assert.equal(page.writes, 0);
  stop();
});

test("another tab's change to another key changes nothing", (t) => {
  const page = withPage(t, { 'words@a:example.org': '["a"]' });
  const words = wordsAtom('words@a:example.org');
  const store = createStore();
  let told = 0;
  const stop = store.sub(words, () => {
    told += 1;
  });
  const before = store.get(words);
  // A user ID that begins as this one does is another account.
  page.otherTab('words@a:example.org.net', '["b"]');
  page.otherTab('words', '["b"]');
  assert.equal(store.get(words), before);
  assert.equal(told, 0);
  stop();
});

test('nothing listens once nobody shows the value, and listening starts again', (t) => {
  const page = withPage(t, { words: '["a"]' });
  const words = wordsAtom();
  const store = createStore();
  const first = store.sub(words, () => undefined);
  const second = store.sub(words, () => undefined);
  first();
  page.otherTab('words', '["b"]');
  assert.deepEqual(store.get(words), ['b'], 'the one still showing it hears');
  second();
  assert.equal(page.listeners, 0);
  const again = store.sub(words, () => undefined);
  page.otherTab('words', '["c"]');
  assert.deepEqual(store.get(words), ['c']);
  again();
  assert.equal(page.listeners, 0);
});
