import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../../backend/protocol.gen';
import type { AppBackend } from '../../state/backend';
import {
  AddAccountAttempt,
  CanceledSignIn,
  isCanceled,
  isClaimed,
  runOnSlot,
  settleClaims,
} from './addAccountAttempt';
import { pendingAccount, pendingAccountUsed } from './login/pendingAccount';

// The claims are kept in the browser's storage, which these tests stand in
// for (read when used, not when the module loads).
const stored = new Map<string, string>();
(globalThis as { window?: unknown }).window = {
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  },
};

type Summary = Partial<AccountSummary> & { account: string; slot: string };

const fakeBackend = () => {
  const accounts = new Map<string, Summary>();
  const sent: [string, unknown, string | undefined][] = [];
  let slots = 0;
  const backend = {
    accounts: {
      get: (account: string) => accounts.get(account) as AccountSummary | undefined,
      all: () => Array.from(accounts.values()) as AccountSummary[],
    },
    client: {
      request: async (method: string, params: unknown, account?: string) => {
        sent.push([method, params, account]);
        if (method === 'accounts.beginLogin') {
          slots += 1;
          const key = `pending:s${slots}`;
          accounts.set(key, { account: key, slot: `s${slots}`, phase: 'pending' });
          return { account: key };
        }
        if (method === 'accounts.remove') {
          const { account: removed } = params as { account: string };
          accounts.delete(removed);
          return { sessionEnded: true };
        }
        throw new Error(`unexpected ${method}`);
      },
    },
  } as unknown as AppBackend;
  /** The login on `key` went through as `mxid`. */
  const signIn = (key: string, mxid: string) => {
    const blank = accounts.get(key);
    assert.ok(blank);
    accounts.delete(key);
    accounts.set(mxid, { account: mxid, slot: blank.slot, phase: 'ready', userId: mxid });
  };
  const removals = () => sent.filter(([method]) => method === 'accounts.remove').map(([, p]) => p);
  return { backend, signIn, removals, accounts };
};

test('a login that goes through after its attempt was canceled is signed out again', { skip: 'held: the cleanup must first tell its own session from the user\'s' }, async () => {
  stored.clear();
  const { backend, signIn, removals } = fakeBackend();
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  assert.ok(isClaimed(key));
  let answer: (value: { account: string; switched: boolean }) => void = () => {};
  const login = runOnSlot(
    backend,
    key,
    () =>
      new Promise<{ account: string; switched: boolean }>((resolve) => {
        answer = resolve;
      }),
    (result) => (result.switched ? undefined : result.account)
  );
  // Canceled while the homeserver's answer is on its way: nothing is
  // removed yet, which would drop the answer and leave its device behind.
  attempt.cancel();
  await Promise.resolve();
  assert.deepEqual(removals(), []);
  signIn(key, '@new:example.org');
  answer({ account: '@new:example.org', switched: false });
  await assert.rejects(login, CanceledSignIn);
  assert.deepEqual(removals(), [{ account: '@new:example.org' }]);
  assert.equal(isClaimed(key), false);
});

test('a canceled attempt removes its own blank slot, and a request on it does not start', async () => {
  stored.clear();
  const { backend, removals } = fakeBackend();
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  attempt.cancel();
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.deepEqual(removals(), [{ account: key }]);
  let started = false;
  await assert.rejects(
    runOnSlot(
      backend,
      key,
      async () => {
        started = true;
      },
      () => undefined
    ),
    CanceledSignIn
  );
  assert.equal(started, false);
});

test("another tab's attempt never runs on a slot an attempt took, nor does a sign-in page", async () => {
  stored.clear();
  pendingAccountUsed();
  const { backend } = fakeBackend();
  const first = await new AddAccountAttempt(backend).slot();
  const second = await new AddAccountAttempt(backend).slot();
  assert.notEqual(first, second);
  // The sign-in pages' blank login is a slot of its own, not a taken one.
  const shared = await pendingAccount(backend);
  assert.notEqual(shared, first);
  assert.notEqual(shared, second);
});

test('a session a canceled attempt made after all is signed out by any tab that sees it', { skip: 'held: the cleanup must first tell its own session from the user\'s' }, async () => {
  stored.clear();
  const { backend, signIn, removals } = fakeBackend();
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  // The tab that canceled went away while its login was on its way, which
  // went through in the shared backend.
  stored.set(
    'dirac.addAccountClaims',
    JSON.stringify({ [key]: { state: 'canceled', at: Date.now() } })
  );
  signIn(key, '@late:example.org');
  settleClaims(backend);
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.deepEqual(removals(), [{ account: '@late:example.org' }]);
  assert.equal(isClaimed(key), false);
});

test('a sign-on returns only to the attempt that waits for it, in time', async () => {
  stored.clear();
  const { backend } = fakeBackend();
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  assert.equal(attempt.depart('a1', 'example.org', 'pending:other'), false);
  assert.equal(attempt.depart('a1', 'example.org', key), true);
  // A second sign-on replaces the first, whose return is refused.
  assert.equal(attempt.depart('a2', 'example.org', key), true);
  assert.equal(attempt.arrive('a1'), undefined);
  assert.deepEqual(attempt.arrive('a2'), { server: 'example.org', slot: key });
  // Once.
  assert.equal(attempt.arrive('a2'), undefined);
  attempt.depart('a3', 'example.org', key);
  attempt.cancel();
  assert.equal(attempt.arrive('a3'), undefined);
});

test('a token that comes back for a canceled attempt after its slot went signs in nowhere', async () => {
  stored.clear();
  pendingAccountUsed();
  const { backend, removals } = fakeBackend();
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  attempt.cancel();
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.deepEqual(removals(), [{ account: key }]);
  // The slot is gone and its claim with it; this tab still refuses a login
  // on it (`usablePendingAccount` and `loginWithToken` ask this first).
  assert.equal(isClaimed(key), false);
  assert.equal(isCanceled(key), true);
});
