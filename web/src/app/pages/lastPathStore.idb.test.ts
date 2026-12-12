import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';

const stored = new Map<string, string>();
const globals = globalThis as unknown as Record<string, unknown>;
globals.localStorage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, value),
  removeItem: (key: string) => stored.delete(key),
};
globals.window = globalThis;

const ANA = '@ana:example.org';
const BO = '@bo:example.org';
const settled = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 50);
  });
const runsOn = (app: boolean, userAgent: string) => {
  globals.isTauri = app;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent } });
};
const PHONE = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140 Mobile';

test('on Android a start opens the last address, also when the WebView lost it', async () => {
  runsOn(true, PHONE);
  const { deleteLastActivePath, getLastActivePath, setLastActivePath } = await import(
    './lastActivePath'
  );
  const { restoreLastPaths } = await import('./lastPathStore');
  setLastActivePath(ANA, '/home/!tapped:example.org/$event/', 'sign-in-1');
  setLastActivePath(BO, '/home/!kept:example.org/', 'sign-in-2');
  const onDisk = new Map(stored);
  setLastActivePath(ANA, '/home/!last:example.org/', 'sign-in-1');
  await settled();

  // The process ended before the WebView wrote the last one down.
  stored.clear();
  onDisk.forEach((value, key) => stored.set(key, value));
  assert.equal(getLastActivePath(ANA, 'sign-in-1'), '/home/!tapped:example.org/$event/');
  await restoreLastPaths();
  assert.equal(getLastActivePath(ANA, 'sign-in-1'), '/home/!last:example.org/');
  assert.equal(getLastActivePath(BO, 'sign-in-2'), '/home/!kept:example.org/');

  // A removal forgets the copy too.
  deleteLastActivePath(ANA, 'sign-in-1');
  await settled();
  await restoreLastPaths();
  assert.equal(getLastActivePath(ANA, 'sign-in-1'), undefined);
});

test('elsewhere no copy is kept or put back', async () => {
  runsOn(false, 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140');
  const { getLastActivePath, setLastActivePath } = await import('./lastActivePath');
  const { restoreLastPaths } = await import('./lastPathStore');
  setLastActivePath(BO, '/home/!browser:example.org/', 'sign-in-2');
  await settled();
  runsOn(true, PHONE);
  stored.clear();
  await restoreLastPaths();
  assert.equal(getLastActivePath(BO, 'sign-in-2'), '/home/!kept:example.org/');
});
