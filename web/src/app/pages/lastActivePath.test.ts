import test from 'node:test';
import assert from 'node:assert/strict';

const stored = new Map<string, string>();
(globalThis as unknown as Record<string, unknown>).localStorage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, value),
  removeItem: (key: string) => stored.delete(key),
};

const USER = '@reader:example.org';

test('an address names the sign-in that left it, and only that sign-in opens it', async () => {
  const { getLastActivePath, setLastActivePath } = await import('./lastActivePath');
  setLastActivePath(USER, '/home/!room:example.org/', 'sign-in-1');
  assert.equal(getLastActivePath(USER, 'sign-in-1'), '/home/!room:example.org/');
  assert.equal(getLastActivePath(USER, 'sign-in-2'), undefined);
});

test('a removal forgets its own sign-in address, never a later sign-in one', async () => {
  const { deleteLastActivePath, getLastActivePath, setLastActivePath } = await import(
    './lastActivePath'
  );
  setLastActivePath(USER, '/home/!new:example.org/', 'sign-in-2');
  deleteLastActivePath(USER, 'sign-in-1');
  assert.equal(getLastActivePath(USER, 'sign-in-2'), '/home/!new:example.org/');
  deleteLastActivePath(USER, 'sign-in-2');
  assert.equal(getLastActivePath(USER, 'sign-in-2'), undefined);
});

test('an address kept before addresses named their sign-in is any sign-in one', async () => {
  const { deleteLastActivePath, getLastActivePath } = await import('./lastActivePath');
  stored.set(`last_active_path:${USER}`, '/home/!old:example.org/');
  assert.equal(getLastActivePath(USER, 'sign-in-3'), '/home/!old:example.org/');
  deleteLastActivePath(USER, 'sign-in-3');
  assert.equal(stored.has(`last_active_path:${USER}`), false);
});
