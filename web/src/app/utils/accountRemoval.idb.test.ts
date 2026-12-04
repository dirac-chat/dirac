// Signs an account out against fake-indexeddb, with another account still
// signed in, and checks what the page saved is gone.
import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../backend/protocol.gen';

const stored = new Map<string, string>();
const storage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, String(value)),
  removeItem: (key: string) => stored.delete(key),
  clear: () => stored.clear(),
  key: (index: number) => [...stored.keys()][index] ?? null,
  get length() {
    return stored.size;
  },
};
// The avatar channel to other tabs would keep the test process open.
Object.assign(globalThis, {
  window: globalThis,
  localStorage: storage,
  BroadcastChannel: undefined,
});

const summary = (slot: string, account: string, signIn: string): AccountSummary =>
  ({ slot, account, userId: account, phase: 'ready', order: 0, signIn } as AccountSummary);

const fakeBackend = (accounts: AccountSummary[], removed: string[]) =>
  ({
    accounts: { all: () => accounts },
    client: {
      request: async (method: string, params: { account: string }) => {
        removed.push(`${method} ${params.account}`);
        return { sessionEnded: true, neverReached: false };
      },
    },
  } as never);

test('signing out one of two accounts deletes the avatars and pack images saved on this device', async () => {
  const { writeAvatarMedia, readAvatarMedia } = await import('./avatar-media-store');
  const { putPackMedia, getPackMedia } = await import('./pack-media-store');
  const { removeAccount } = await import('./accountRemoval');
  await writeAvatarMedia(
    'https://example.org\n@a:example.org\nmxc://example.org/a',
    new Blob(['a'])
  );
  await putPackMedia('mxc://example.org/pack', new Blob(['p']));
  storage.setItem('dirac_message_cache', '{"$e":{"body":"secret"}}');

  const removed: string[] = [];
  const accounts = [
    summary('s1', '@a:example.org', 'sign-in-1'),
    summary('s2', '@b:example.org', 'sign-in-2'),
  ];
  await removeAccount(fakeBackend(accounts, removed), '@a:example.org', { signIn: 'sign-in-1' });

  assert.deepEqual(removed, ['accounts.remove pending:s1']);
  assert.equal(
    (await readAvatarMedia('https://example.org\n@a:example.org\nmxc://example.org/a')).blob,
    undefined
  );
  assert.equal(await getPackMedia('mxc://example.org/pack'), undefined);
  // The texts of deleted messages it kept are its own: none is left.
  assert.ok(!(storage.getItem('dirac_message_cache') ?? '').includes('secret'));
});

test('a sign-out of a sign-in that already ended removes nothing', async () => {
  const { removeAccount } = await import('./accountRemoval');
  const removed: string[] = [];
  const accounts = [summary('s1', '@a:example.org', 'sign-in-3')];
  await assert.rejects(
    removeAccount(fakeBackend(accounts, removed), '@a:example.org', { signIn: 'sign-in-1' }),
    /already ended/
  );
  assert.deepEqual(removed, []);
});
