import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary, KeptEmojiUsage } from '../../backend/protocol.gen';
import {
  KeptStorage,
  importEmojiUsage,
  importEmojiUsageOfAccounts,
  keptEmojiUsage,
} from './emoji-usage-import';

const memoryStorage = (
  entries: Record<string, string>
): KeptStorage & { data: Map<string, string> } => {
  const data = new Map(Object.entries(entries));
  return {
    data,
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
};

const ALICE = '@alice:example.org';
const prefix = (homeserver: string, userId: string) =>
  `dirac-emoji-usage:${encodeURIComponent(homeserver)}:${encodeURIComponent(userId)}:`;
const journal = {
  operations: [
    { id: '$unsent', at: 150, target: '$unsent', kind: 'message', emojis: [{ key: '🐙' }] },
  ],
  floor: { at: 100, id: '$f' },
  dirty: true,
};

const kept = () =>
  memoryStorage({
    [`${prefix('https://example.org', ALICE)}chat.dirac.emoji_usage.v1.w.0`]:
      JSON.stringify(journal),
    [`${prefix('https://example.org/', ALICE)}floor`]: JSON.stringify({
      floor: { at: 100, id: '$f' },
    }),
    [`${prefix('https://example.org', ALICE)}since`]: '42',
    [`${prefix('https://example.org', ALICE)}reaction:$x`]: JSON.stringify({ at: 150 }),
    [`${prefix('https://example.org', ALICE)}chat.dirac.emoji_usage.v1.w.1`]: '{not json',
    [`${prefix('https://example.org', '@bob:example.org')}floor`]: JSON.stringify({ floor: {} }),
    unrelated: '1',
  });

test("v1.9.3's journals and floor of the account are found, and nothing else", () => {
  const found = keptEmojiUsage(kept(), ALICE);
  assert.deepEqual(found.map((entry) => entry.name).sort(), [
    'chat.dirac.emoji_usage.v1.w.0',
    'floor',
  ]);
  assert.deepEqual(found.find((entry) => entry.name !== 'floor')?.value, journal);
});

test('the import is marked done only once the backend stored it', async () => {
  const storage = kept();
  const sent: KeptEmojiUsage[][] = [];
  await assert.rejects(
    importEmojiUsage(
      storage,
      async () => {
        throw new Error('not stored');
      },
      ALICE,
      ALICE
    )
  );
  await importEmojiUsage(
    storage,
    async (entries) => {
      sent.push(entries);
    },
    ALICE,
    ALICE
  );
  await importEmojiUsage(
    storage,
    async (entries) => {
      sent.push(entries);
    },
    ALICE,
    ALICE
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].length, 2);
  // Nothing kept for another account: nothing to send, done all the same.
  await importEmojiUsage(
    storage,
    async (entries) => {
      sent.push(entries);
    },
    '@carol:example.org',
    '@carol:example.org'
  );
  assert.equal(sent.length, 1);
});

test('each ready account is imported, a failed one again when the accounts change', async () => {
  const storage = kept();
  let accounts: AccountSummary[] = [
    { account: 'pending:1', slot: '1', phase: 'pending', order: 0 } as AccountSummary,
    { account: ALICE, slot: '2', phase: 'restoring', userId: ALICE, order: 1 } as AccountSummary,
  ];
  let listener = () => {};
  let fail = true;
  const asked: string[] = [];
  importEmojiUsageOfAccounts(
    () => storage,
    async (_, account) => {
      asked.push(account);
      if (fail) throw new Error('not yet');
    },
    () => accounts,
    (l) => {
      listener = l;
    }
  );
  assert.deepEqual(asked, []);
  accounts = accounts.map((a) => (a.account === ALICE ? { ...a, phase: 'ready' } : a));
  listener();
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.deepEqual(asked, [ALICE]);
  fail = false;
  listener();
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  listener();
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.deepEqual(asked, [ALICE, ALICE]);
});
