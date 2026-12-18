import test from 'node:test';
import assert from 'node:assert/strict';
import {
  asStorage,
  BackendStorage,
  Change,
  keepThemeOnly,
  RETRY_MS,
  takeOver,
  themeOnly,
} from './pageStorage';

const recorder = () => {
  const writes: Array<{ clear: boolean; changes: Change[] }> = [];
  const write = async (clear: boolean, changes: Change[]) => {
    writes.push({ clear, changes });
  };
  return { writes, write };
};

test('every change goes to the backend, in order, a batch per turn', async () => {
  const { writes, write } = recorder();
  const backend = new BackendStorage([['kept', 'old']], write);
  const storage = asStorage(backend);
  storage.setItem('a', '1');
  storage.setItem('a', '2');
  storage.removeItem('kept');
  storage.removeItem('never-there');
  await backend.flush();
  assert.deepEqual(writes, [
    {
      clear: false,
      changes: [
        ['a', '1'],
        ['a', '2'],
        ['kept', null],
      ],
    },
  ]);
  storage.clear();
  storage.setItem('b', 'x');
  await backend.flush();
  assert.deepEqual(writes[1], { clear: true, changes: [['b', 'x']] });
  assert.equal(storage.getItem('a'), null);
  assert.equal(storage.getItem('b'), 'x');
});

test('items read, listed and deleted as properties, as localStorage allows', async () => {
  const { writes, write } = recorder();
  const backend = new BackendStorage(
    [
      ['draft-1', 'x'],
      ['draft-2', 'y'],
    ],
    write
  );
  const storage = asStorage(backend);
  assert.deepEqual(Object.keys(storage), ['draft-1', 'draft-2']);
  assert.equal(storage.length, 2);
  assert.equal(storage.key(1), 'draft-2');
  assert.equal((storage as unknown as Record<string, string>)['draft-1'], 'x');
  assert.ok('draft-2' in storage);
  delete (storage as unknown as Record<string, string>)['draft-1'];
  (storage as unknown as Record<string, string>).other = 'z';
  await backend.flush();
  assert.deepEqual(writes[0].changes, [
    ['draft-1', null],
    ['other', 'z'],
  ]);
});

/** A webview's storage over a map. */
const webviewOver = (webview: Map<string, string>): Storage =>
  ({
    get length() {
      return webview.size;
    },
    key: (i: number) => Array.from(webview.keys())[i] ?? null,
    getItem: (k: string) => webview.get(k) ?? null,
    setItem: (k: string, v: string) => {
      webview.set(k, v);
    },
    removeItem: (k: string) => {
      webview.delete(k);
    },
  } as Storage);

test('what the webview kept moves over once, never over what the backend keeps', () => {
  const webview = new Map([
    ['settings', 'from the webview'],
    ['dirac_message_cache', 'texts'],
    ['matrix-setting-audio-input', 'a microphone'],
  ]);
  const items = new Map([['settings', 'from the backend']]);
  assert.deepEqual(takeOver(webviewOver(webview), items), [['dirac_message_cache', 'texts']]);
  assert.equal(items.get('settings'), 'from the backend');
  assert.equal(items.get('dirac_message_cache'), 'texts');
  assert.equal(items.has('matrix-setting-audio-input'), false, "Element Call's stays");
});

test("the webview keeps the theme and Element Call's items, nothing else", () => {
  const webview = new Map([
    ['settings', JSON.stringify({ themeId: 'dark-theme', pinned: '!secret:example.org' })],
    ['dirac_message_cache', 'texts'],
    ['matrix-setting-audio-input', 'a microphone'],
    ['mx_pending_events_!room:example.org', '[]'],
    ['loglevel', 'WARN'],
  ]);
  keepThemeOnly(webviewOver(webview), webview.get('settings'));
  assert.deepEqual(Object.fromEntries(webview), {
    'matrix-setting-audio-input': 'a microphone',
    'mx_pending_events_!room:example.org': '[]',
    loglevel: 'WARN',
    settings: JSON.stringify({ themeId: 'dark-theme' }),
  });
  // At the app's start, no call runs: what its client kept by room or user goes.
  webview.set('mxjssdk_memory_filter_FILTER_SYNC_@me:example.org', '1');
  keepThemeOnly(webviewOver(webview), webview.get('settings'), true);
  assert.deepEqual(Object.fromEntries(webview), {
    'matrix-setting-audio-input': 'a microphone',
    loglevel: 'WARN',
    settings: JSON.stringify({ themeId: 'dark-theme' }),
  });
});

test('the webview keeps only the theme of the settings', () => {
  const settings = JSON.stringify({
    themeId: 'dark-theme',
    useSystemTheme: false,
    lightThemeId: 'light-theme',
    darkThemeId: 'dark-theme',
    pinnedRoom: '!secret:example.org',
    lastHomeserver: 'example.org',
  });
  assert.deepEqual(JSON.parse(themeOnly(settings) ?? 'null'), {
    themeId: 'dark-theme',
    useSystemTheme: false,
    lightThemeId: 'light-theme',
    darkThemeId: 'dark-theme',
  });
  assert.equal(themeOnly('not json'), undefined);
});

test('a write that failed goes again at once when the window closes', async () => {
  const writes: Change[][] = [];
  let failing = true;
  const backend = new BackendStorage([], async (_clear, changes) => {
    if (failing) throw new Error('the disk is busy');
    writes.push(changes);
  });
  asStorage(backend).setItem('draft', 'last words');
  await backend.flush();
  assert.equal(writes.length, 0);
  failing = false;
  await backend.flush();
  assert.deepEqual(writes, [[['draft', 'last words']]]);
});

test('a write that fails is said, kept and sent again ahead of the next', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const writes: Array<{ clear: boolean; changes: Change[] }> = [];
  let failing = true;
  const write = async (clear: boolean, changes: Change[]) => {
    if (failing) throw new Error('the disk is full');
    writes.push({ clear, changes });
  };
  const heard: unknown[] = [];
  const lastHeard = () => heard[heard.length - 1];
  const lastWrite = () => writes[writes.length - 1];
  const backend = new BackendStorage([], write, undefined, (error) => heard.push(error));
  const storage = asStorage(backend);
  storage.setItem('draft', 'first words');
  await backend.flush();
  assert.equal(String(heard[0]), 'Error: the disk is full', 'the failure is heard');
  assert.equal(writes.length, 0);
  // The next change carries the failed one ahead of it.
  failing = false;
  storage.setItem('draft', 'more words');
  await backend.flush();
  assert.deepEqual(writes, [
    {
      clear: false,
      changes: [
        ['draft', 'first words'],
        ['draft', 'more words'],
      ],
    },
  ]);
  assert.equal(lastHeard(), undefined, 'and that it was written after all');

  // Without a next change, it goes again on its own.
  failing = true;
  storage.setItem('setting', 'on');
  await backend.flush();
  failing = false;
  t.mock.timers.tick(RETRY_MS);
  await backend.flush();
  assert.deepEqual(lastWrite(), { clear: false, changes: [['setting', 'on']] });

  // A clear that fails stays a clear.
  failing = true;
  storage.clear();
  await backend.flush();
  failing = false;
  storage.setItem('after', '1');
  await backend.flush();
  assert.deepEqual(lastWrite(), { clear: true, changes: [['after', '1']] });
});

/**
 * The app as its windows see it: it writes each batch in the order it gets
 * them, and tells every window, in that order, what was written.
 */
const sharedApp = () => {
  const held = new Map<string, string>();
  const windows: Array<{ name: string; storage: BackendStorage }> = [];
  const told: Array<{ from: string; clear: boolean; changes: Change[] }> = [];
  const writer =
    (name: string) =>
    async (clear: boolean, changes: Change[]): Promise<void> => {
      if (clear) held.clear();
      changes.forEach(([key, value]) => {
        if (value === null) held.delete(key);
        else held.set(key, value);
      });
      told.push({ from: name, clear, changes });
    };
  const open = (name: string) => {
    const storage = new BackendStorage(held.entries(), writer(name));
    windows.push({ name, storage });
    return storage;
  };
  /** Delivers what the app told, to every window, in order. */
  const tell = () => {
    told.splice(0).forEach((written) => {
      windows.forEach(({ name, storage }) => storage.written(name, written));
    });
  };
  return { held, open, tell };
};

test("each window of the app hears the others' changes", async () => {
  const app = sharedApp();
  const window = app.open('window');
  const tab = app.open('tab');
  window.setItem('settings', 'dark');
  await window.flush();
  app.tell();
  assert.equal(tab.getItem('settings'), 'dark');
  tab.removeItem('settings');
  await tab.flush();
  app.tell();
  assert.equal(window.getItem('settings'), null);
});

test('every window ends with what the app holds, whoever wrote last', async () => {
  const app = sharedApp();
  const window = app.open('window');
  const tab = app.open('tab');
  // Both change one item before either hears the other.
  window.setItem('k', 'from the window');
  tab.setItem('k', 'from the tab');
  await window.flush();
  // The tab hears the window's before its own is written: its own comes after.
  app.tell();
  assert.equal(tab.getItem('k'), 'from the tab');
  await tab.flush();
  app.tell();
  assert.equal(app.held.get('k'), 'from the tab');
  assert.equal(window.getItem('k'), 'from the tab');
  assert.equal(tab.getItem('k'), 'from the tab');
});

test("a window's clear takes what the others wrote before it", async () => {
  const app = sharedApp();
  const window = app.open('window');
  const tab = app.open('tab');
  tab.setItem('a', '1');
  window.clear();
  await tab.flush();
  await window.flush();
  app.tell();
  assert.deepEqual([...app.held], []);
  assert.equal(window.getItem('a'), null);
  assert.equal(tab.getItem('a'), null);
});

test('a window that missed what it was told takes what the app holds, but its own', async () => {
  const app = sharedApp();
  const window = app.open('window');
  const tab = app.open('tab');
  window.setItem('a', '1');
  window.setItem('b', '2');
  await window.flush();
  // The tab missed it, and has a change of its own on the way.
  tab.setItem('b', 'mine');
  const changed = tab.reloaded(app.held.entries());
  assert.deepEqual(changed, [['a', null, '1']]);
  assert.equal(tab.getItem('b'), 'mine');
});
