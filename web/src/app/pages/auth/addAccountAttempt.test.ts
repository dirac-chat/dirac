import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { BackendError } from '../../../backend/client';
import type { AppBackend } from '../../state/backend';
import {
  AddAccountAttempt,
  CanceledSignIn,
  isCanceled,
  isClaimed,
  pageSignInsOver,
  runOnSlot,
  settleClaims,
  wasVoided,
} from './addAccountAttempt';
import { pendingAccount, pendingAccountUsed, untilListed } from './login/pendingAccount';
import { turnOf } from './pageSignIns';

// The claims are kept in the browser's storage, which these tests stand in
// for (read when used, not when the module loads).
const stored = new Map<string, string>();
(globalThis as { window?: unknown }).window = {
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  },
  // As it is when a test runs: one may play the clock.
  setTimeout: (run: () => void, ms: number) => setTimeout(run, ms),
};

type Summary = Partial<AccountSummary> & { account: string; slot: string };

// Slots are random in the backend, never reused: unique across tests too
// (this module keeps what a tab canceled for the tab's life).
let slots = 0;

const fakeBackend = () => {
  const accounts = new Map<string, Summary>();
  // The token each blank login was begun with, by its pending key.
  const tokens = new Map<string, string | undefined>();
  const tokenOf = (account: string) =>
    tokens.get(account) ?? tokens.get(`pending:${accounts.get(account)?.slot ?? ''}`);
  const sent: [string, unknown, string | undefined][] = [];
  /** Why the next removals fail, in turn. */
  const failing: BackendError['code'][] = [];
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
          tokens.set(key, (params as { attempt?: string }).attempt);
          accounts.set(key, { account: key, slot: `s${slots}`, phase: 'pending' });
          return { account: key };
        }
        if (method === 'accounts.remove') {
          const code = failing.shift();
          if (code) throw new BackendError({ code, message: 'not removed' });
          // As the backend: a pending key names its slot, whatever it holds.
          const { account: removed } = params as { account: string };
          const slot = removed.startsWith('pending:')
            ? removed.slice('pending:'.length)
            : undefined;
          const listed = Array.from(accounts.values()).find((each) =>
            slot !== undefined ? each.slot === slot : each.account === removed
          );
          if (listed) accounts.delete(listed.account);
          return { sessionEnded: true };
        }
        throw new Error(`unexpected ${method}`);
      },
    },
  } as unknown as AppBackend;
  /** The login on `key` went through as `mxid`, on the device `deviceId`. */
  const signIn = (key: string, mxid: string, deviceId = 'NEWDEVICE') => {
    const blank = accounts.get(key);
    assert.ok(blank);
    accounts.delete(key);
    accounts.set(mxid, {
      account: mxid,
      slot: blank.slot,
      phase: 'ready',
      userId: mxid,
      deviceId,
    });
  };
  /** An account signed in before any attempt, on a slot of its own. */
  const signedInBefore = (mxid: string, deviceId: string) => {
    accounts.set(mxid, { account: mxid, slot: 'mine', phase: 'ready', userId: mxid, deviceId });
  };
  /** The removals asked for, each with whether it named the attempt's own token. */
  const removals = () =>
    sent
      .filter(([method]) => method === 'accounts.remove')
      .map(([, p]) => {
        const { account, reason, attempt } = p as {
          account: string;
          reason: string;
          attempt?: string;
        };
        return { account, reason, token: !!attempt && tokenOf(account) === attempt };
      });
  return { backend, signIn, signedInBefore, removals, failing, accounts };
};

type Result = { account: string; deviceId: string; switched: boolean };
const madeBy = (result: Result) =>
  result.switched ? undefined : { userId: result.account, deviceId: result.deviceId };

/** A login on `key` whose answer the test gives. */
const heldLogin = (backend: AppBackend, key: string) => {
  let answer: (value: Result) => void = () => {};
  const login = runOnSlot(
    backend,
    key,
    () =>
      new Promise<Result>((resolve) => {
        answer = resolve;
      }),
    madeBy
  );
  return { login, answer: (value: Result) => answer(value) };
};

const settled = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

/** Lets everything go on that waits for no timer, also with the clock played. */
const turns = () =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

test('a canceled attempt with a login on its way is removed at once, and once', async () => {
  stored.clear();
  const { backend, removals, accounts } = fakeBackend();
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  assert.ok(isClaimed(key));
  const { login, answer } = heldLogin(backend, key);
  // Canceled while the homeserver's answer is on its way: the backend waits
  // for it, and signs out what it made.
  attempt.cancel();
  assert.deepEqual(removals(), [{ account: key, reason: 'abandonedLogin', token: true }]);
  await settled();
  assert.ok(isClaimed(key), 'until it is answered');
  answer({ account: '@new:example.org', deviceId: 'MADE', switched: false });
  await assert.rejects(login, CanceledSignIn);
  assert.equal(removals().length, 1);
  assert.equal(accounts.size, 0);
  assert.equal(isClaimed(key), false);
});

test('an attempt canceled once its account is listed, not answered yet, removes that account', async () => {
  for (const phase of ['restoring', 'ready'] as const) {
    stored.clear();
    const { backend, signIn, removals, accounts } = fakeBackend();
    const attempt = new AddAccountAttempt(backend);
    const key = await attempt.slot();
    const { login, answer } = heldLogin(backend, key);
    signIn(key, '@new:example.org', 'MADE');
    Object.assign(accounts.get('@new:example.org')!, { phase });
    attempt.cancel();
    assert.deepEqual(removals(), [{ account: key, reason: 'abandonedLogin', token: true }]);
    answer({ account: '@new:example.org', deviceId: 'MADE', switched: false });
    await assert.rejects(login, CanceledSignIn);
    await settled();
    assert.equal(removals().length, 1);
    assert.equal(accounts.size, 0);
    assert.equal(isClaimed(key), false);
  }
});

test('a canceled attempt goes also while the list names neither its blank login nor its account', async () => {
  stored.clear();
  const { backend, removals, accounts } = fakeBackend();
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  const { login, answer } = heldLogin(backend, key);
  answer({ account: '@new:example.org', deviceId: 'MADE', switched: false });
  await login;
  // The list follows the backend a moment later.
  accounts.delete(key);
  attempt.cancel();
  await settled();
  assert.deepEqual(removals(), [{ account: key, reason: 'abandonedLogin', token: true }]);
  assert.equal(isClaimed(key), false);
});

test('an attempt whose account opened cannot be given up any more', async () => {
  stored.clear();
  const { backend, signIn, removals, accounts } = fakeBackend();
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  const { login, answer } = heldLogin(backend, key);
  signIn(key, '@new:example.org', 'MADE');
  answer({ account: '@new:example.org', deviceId: 'MADE', switched: false });
  await login;
  attempt.finish();
  attempt.cancel();
  await settled();
  assert.deepEqual(removals(), []);
  assert.ok(accounts.has('@new:example.org'));
});

test('a canceled sign-in to an account signed in already leaves that account as it was', async () => {
  stored.clear();
  const { backend, signedInBefore, removals, accounts } = fakeBackend();
  signedInBefore('@me:example.org', 'MINE');
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  const { login, answer } = heldLogin(backend, key);
  attempt.cancel();
  await Promise.resolve();
  // The backend switched to the account it has: the slot stays blank.
  answer({ account: '@me:example.org', deviceId: 'MINE', switched: true });
  await assert.rejects(login, CanceledSignIn);
  assert.deepEqual(removals(), [{ account: key, reason: 'abandonedLogin', token: true }]);
  assert.deepEqual(accounts.get('@me:example.org'), {
    account: '@me:example.org',
    slot: 'mine',
    phase: 'ready',
    userId: '@me:example.org',
    deviceId: 'MINE',
  });
});

test('a canceled login whose session is still starting is signed out once it says which it is', async () => {
  stored.clear();
  const { backend, removals, accounts } = fakeBackend();
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  const { login, answer } = heldLogin(backend, key);
  // Listed as its user, not started yet: no device to tell it by.
  const slot = key.slice('pending:'.length);
  accounts.delete(key);
  accounts.set('@new:example.org', {
    account: '@new:example.org',
    slot,
    phase: 'restoring',
    userId: '@new:example.org',
  });
  answer({ account: '@new:example.org', deviceId: 'MADE', switched: false });
  await login;
  attempt.cancel();
  await settled();
  assert.deepEqual(removals(), []);
  assert.ok(isClaimed(key));
  // Started, as the device the login returned: it goes.
  accounts.set('@new:example.org', {
    account: '@new:example.org',
    slot,
    phase: 'ready',
    userId: '@new:example.org',
    deviceId: 'MADE',
  });
  settleClaims(backend);
  await settled();
  assert.deepEqual(removals(), [{ account: key, reason: 'abandonedLogin', token: true }]);
  assert.equal(isClaimed(key), false);
});

test('a canceled attempt whose slot holds a session other than its own leaves it', async () => {
  stored.clear();
  const { backend, signIn, removals, accounts } = fakeBackend();
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  const { login, answer } = heldLogin(backend, key);
  answer({ account: '@new:example.org', deviceId: 'MADE', switched: false });
  await login;
  // Whatever put another session there, the attempt did not make it.
  signIn(key, '@new:example.org', 'SOMEONE_ELSES');
  attempt.cancel();
  await settled();
  assert.deepEqual(removals(), []);
  assert.ok(accounts.has('@new:example.org'));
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
  assert.deepEqual(removals(), [{ account: key, reason: 'abandonedLogin', token: true }]);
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

test('a session a canceled attempt recorded as its own is signed out by any tab that sees it', async () => {
  stored.clear();
  const { backend, signIn, removals, accounts } = fakeBackend();
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  // The tab that canceled recorded the session its login made, and went
  // away before it was signed out.
  stored.set(
    'dirac.addAccountClaims',
    JSON.stringify({
      [key]: {
        state: 'canceled',
        at: Date.now(),
        made: { userId: '@late:example.org', deviceId: 'LATE' },
      },
    })
  );
  signIn(key, '@late:example.org', 'LATE');
  settleClaims(backend);
  await settled();
  assert.deepEqual(removals(), [{ account: key, reason: 'abandonedLogin', token: true }]);
  assert.equal(accounts.has('@late:example.org'), false);
  assert.equal(isClaimed(key), false);
});

test('no claim, whatever it says, signs out a session it did not record as its own', async () => {
  stored.clear();
  const { backend, signIn, signedInBefore, removals, accounts } = fakeBackend();
  signedInBefore('@me:example.org', 'MINE');
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  signIn(key, '@late:example.org', 'LATE');
  const long = Date.now() - 7 * 24 * 60 * 60_000;
  stored.set(
    'dirac.addAccountClaims',
    JSON.stringify({
      // Canceled long ago, nothing recorded: the session stays.
      [key]: { state: 'canceled', at: long },
      // Claims naming the slot of an account signed in before, with and
      // without a session recorded, its own device among them.
      'pending:mine': {
        state: 'canceled',
        at: long,
        made: { userId: '@me:example.org', deviceId: 'OTHER' },
      },
    })
  );
  settleClaims(backend);
  await settled();
  stored.set(
    'dirac.addAccountClaims',
    JSON.stringify({ 'pending:mine': { state: 'open', at: long } })
  );
  settleClaims(backend);
  await settled();
  assert.deepEqual(removals(), []);
  assert.ok(accounts.has('@me:example.org'));
  assert.ok(accounts.has('@late:example.org'));
});

test('a canceled attempt whose account was opened elsewhere leaves it, and asks once', async (t) => {
  stored.clear();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { backend, signIn, removals, failing, accounts } = fakeBackend();
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  const { login, answer } = heldLogin(backend, key);
  signIn(key, '@new:example.org', 'MADE');
  answer({ account: '@new:example.org', deviceId: 'MADE', switched: false });
  await login;
  failing.push('conflict');
  attempt.cancel();
  await turns();
  assert.equal(isClaimed(key), false);
  settleClaims(backend);
  t.mock.timers.tick(60 * 60_000);
  await turns();
  assert.equal(removals().length, 1);
  assert.ok(accounts.has('@new:example.org'));
});

test('a removal that failed is tried again, less and less often, until it goes', async (t) => {
  for (const signedIn of [true, false]) {
    stored.clear();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const { backend, signIn, removals, failing, accounts } = fakeBackend();
    const attempt = new AddAccountAttempt(backend);
    const key = await attempt.slot();
    if (signedIn) {
      const { login, answer } = heldLogin(backend, key);
      signIn(key, '@new:example.org', 'MADE');
      answer({ account: '@new:example.org', deviceId: 'MADE', switched: false });
      await login;
    }
    failing.push('network', 'internal');
    attempt.cancel();
    await turns();
    assert.ok(isClaimed(key));
    // The list changing meanwhile asks no sooner.
    settleClaims(backend);
    t.mock.timers.tick(1_999);
    await turns();
    assert.equal(removals().length, 1);
    t.mock.timers.tick(1);
    await turns();
    assert.equal(removals().length, 2);
    t.mock.timers.tick(3_999);
    await turns();
    assert.equal(removals().length, 2);
    t.mock.timers.tick(1);
    await turns();
    assert.equal(removals().length, 3);
    assert.ok(removals().every(({ token }) => token));
    assert.equal(accounts.size, 0);
    assert.equal(isClaimed(key), false);
    t.mock.timers.tick(60 * 60_000);
    await turns();
    assert.equal(removals().length, 3);
    t.mock.timers.reset();
  }
});

test('a removal that stopped part way is finished, also after a reload', async (t) => {
  for (const reloaded of [false, true]) {
    stored.clear();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const { backend, signIn, removals, failing, accounts } = fakeBackend();
    const attempt = new AddAccountAttempt(backend);
    const key = await attempt.slot();
    const made = { userId: '@new:example.org', deviceId: 'MADE' };
    const stop = () => {
      signIn(key, made.userId, made.deviceId);
      Object.assign(accounts.get(made.userId)!, {
        phase: 'failed',
        deviceId: undefined,
        cleaning: { removing: true, running: false, deleted: false },
      });
    };
    if (reloaded) {
      // What the tab before this one left.
      const claims = JSON.parse(stored.get('dirac.addAccountClaims') ?? '{}');
      Object.assign(claims[key], { state: 'canceled', made });
      stored.set('dirac.addAccountClaims', JSON.stringify(claims));
      stop();
    } else {
      const { login, answer } = heldLogin(backend, key);
      answer({ account: made.userId, deviceId: made.deviceId, switched: false });
      await login;
      failing.push('internal');
      attempt.cancel();
      await turns();
      stop();
    }
    settleClaims(backend);
    t.mock.timers.tick(10_000);
    await turns();
    assert.equal(removals().length, reloaded ? 1 : 2);
    assert.equal(accounts.size, 0);
    assert.equal(isClaimed(key), false);
    t.mock.timers.reset();
  }
});

test('what an attempt left whose tab went before the answer goes by its token', async (t) => {
  stored.clear();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { backend, signIn, removals, accounts } = fakeBackend();
  const key = await new AddAccountAttempt(backend).slot();
  // Another tab canceled it, and says nothing of what it made.
  const claims = JSON.parse(stored.get('dirac.addAccountClaims') ?? '{}');
  claims[key].state = 'canceled';
  stored.set('dirac.addAccountClaims', JSON.stringify(claims));
  signIn(key, '@late:example.org', 'LATE');
  settleClaims(backend);
  await turns();
  assert.deepEqual(removals(), [], 'that tab may still do it');
  t.mock.timers.tick(10_000);
  await turns();
  assert.deepEqual(removals(), [{ account: key, reason: 'abandonedLogin', token: true }]);
  assert.equal(accounts.size, 0);
  assert.equal(isClaimed(key), false);
});

test('the claim of an attempt just begun stays while the list does not name its slot yet', async () => {
  stored.clear();
  const { backend, accounts } = fakeBackend();
  const key = await new AddAccountAttempt(backend).slot();
  accounts.delete(key);
  settleClaims(backend);
  assert.ok(isClaimed(key));
  // Past the time a list may take, the slot is gone.
  const claims = JSON.parse(stored.get('dirac.addAccountClaims') ?? '{}');
  claims[key].at = Date.now() - 11_000;
  stored.set('dirac.addAccountClaims', JSON.stringify(claims));
  settleClaims(backend);
  assert.equal(isClaimed(key), false);
  // A canceled one goes at once.
  claims[key] = { state: 'canceled', at: Date.now() };
  stored.set('dirac.addAccountClaims', JSON.stringify(claims));
  settleClaims(backend);
  assert.equal(stored.size, 0);
});

test('an attempt canceled while its slot is still being restored signs in nowhere', async () => {
  stored.clear();
  const { backend, removals, accounts } = fakeBackend();
  const listeners = new Set<() => void>();
  Object.assign(backend.accounts, {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  const slot = key.slice('pending:'.length);
  accounts.set(key, { account: key, slot, phase: 'restoring' });
  const waiting = runOnSlot(
    backend,
    key,
    () => untilListed(backend, key),
    () => undefined
  );
  assert.ok(attempt.busy());
  attempt.cancel();
  accounts.set(key, { account: key, slot, phase: 'pending' });
  listeners.forEach((listener) => listener());
  await assert.rejects(waiting, CanceledSignIn);
  assert.deepEqual(removals(), [{ account: key, reason: 'abandonedLogin', token: true }]);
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
  assert.deepEqual(removals(), [{ account: key, reason: 'abandonedLogin', token: true }]);
  // The slot is gone and its claim with it; this tab still refuses a login
  // on it (`usablePendingAccount` and `loginWithToken` ask this first).
  assert.equal(isClaimed(key), false);
  assert.equal(isCanceled(key), true);
});

test('an attempt that ends at an account signed in already ends what it still had on its way', async () => {
  stored.clear();
  const { backend, signIn, signedInBefore, removals, accounts } = fakeBackend();
  signedInBefore('@robin:example.org', 'OLDDEVICE');
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  const { login, answer } = heldLogin(backend, key);
  signIn(key, '@wren:example.org');
  attempt.finish(true);
  answer({ account: '@wren:example.org', deviceId: 'NEWDEVICE', switched: false });
  await assert.rejects(login, CanceledSignIn);
  assert.deepEqual(removals(), [{ account: key, reason: 'abandonedLogin', token: true }]);
  assert.deepEqual(Array.from(accounts.keys()), ['@robin:example.org']);
});

test('a sign-in that went through takes the place of a sign-on still awaited', async () => {
  stored.clear();
  const { backend } = fakeBackend();
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  assert.equal(attempt.depart('window', 'example.org', key), true);
  const { login, answer } = heldLogin(backend, key);
  assert.equal(wasVoided('window'), false);
  answer({ account: '@wren:example.org', deviceId: 'NEWDEVICE', switched: false });
  await login;
  assert.equal(attempt.arrive('window'), undefined);
  assert.equal(wasVoided('window'), true);
  attempt.finish();
  assert.equal(isClaimed(key), false);
});

test('a sign-on that comes back meanwhile counts once the sign-in sent after it was refused', async () => {
  stored.clear();
  const { backend } = fakeBackend();
  const attempt = new AddAccountAttempt(backend);
  const key = await attempt.slot();
  attempt.depart('window', 'example.org', key);
  let refuse = () => {};
  const refused = runOnSlot(
    backend,
    key,
    () =>
      new Promise<Result>((_, reject) => {
        refuse = () => reject(new Error('no'));
      }),
    madeBy
  );
  let idle = false;
  attempt.idle().then(() => {
    idle = true;
  });
  await settled();
  assert.equal(idle, false);
  refuse();
  await assert.rejects(refused, { message: 'no' });
  await settled();
  assert.equal(idle, true);
  assert.deepEqual(attempt.arrive('window'), { server: 'example.org', slot: key });
});

test('of the sign-ins the pages send, the one sent last stays', async () => {
  stored.clear();
  pendingAccountUsed();
  const { backend, signIn, removals, accounts } = fakeBackend();
  const first = await pendingAccount(backend);
  assert.equal(isClaimed(first), false);
  const { login, answer } = heldLogin(backend, first);
  // A page opened meanwhile has a blank login of its own.
  assert.equal(isClaimed(first), true);
  const second = await pendingAccount(backend);
  assert.notEqual(second, first);
  const later = heldLogin(backend, second);
  signIn(second, '@wren:example.org', 'LATER');
  later.answer({ account: '@wren:example.org', deviceId: 'LATER', switched: false });
  await later.login;
  await assert.rejects(login, { name: 'CanceledSignIn', replaced: true });
  await settled();
  assert.deepEqual(removals(), [{ account: first, reason: 'abandonedLogin', token: true }]);
  answer({ account: '@robin:example.org', deviceId: 'NEWDEVICE', switched: false });
  await settled();
  assert.deepEqual(removals(), [{ account: first, reason: 'abandonedLogin', token: true }]);
  pageSignInsOver();
  settleClaims(backend);
  await settled();
  assert.equal(removals().length, 1);
  assert.deepEqual(Array.from(accounts.keys()), ['@wren:example.org']);
  assert.equal(stored.size, 0);
});

test('a sign-in of the pages stands until one sent after it signed in', async () => {
  stored.clear();
  pendingAccountUsed();
  const { backend, signIn, removals } = fakeBackend();
  const first = await pendingAccount(backend);
  const { login, answer } = heldLogin(backend, first);
  const refused = runOnSlot(
    backend,
    await pendingAccount(backend),
    () => Promise.reject(new Error('no')),
    madeBy
  );
  await assert.rejects(refused, { message: 'no' });
  signIn(first, '@robin:example.org');
  const robin = { account: '@robin:example.org', deviceId: 'NEWDEVICE', switched: false };
  answer(robin);
  assert.deepEqual(await login, robin);
  assert.equal(await turnOf(robin.account).comes(), true);
  // Answered already, it still goes for a later one.
  const third = await pendingAccount(backend);
  const later = heldLogin(backend, third);
  signIn(third, '@wren:example.org', 'LATER');
  later.answer({ account: '@wren:example.org', deviceId: 'LATER', switched: false });
  await later.login;
  await settled();
  assert.deepEqual(removals(), [{ account: first, reason: 'abandonedLogin', token: true }]);
  assert.equal(await turnOf(robin.account).comes(), false);
  pageSignInsOver();
});

test('a sign-in of the pages that is refused leaves its slot for the next', async () => {
  stored.clear();
  pendingAccountUsed();
  const { backend, removals } = fakeBackend();
  const key = await pendingAccount(backend);
  const refused = runOnSlot(backend, key, () => Promise.reject(new Error('no')), madeBy);
  await assert.rejects(refused, { message: 'no' });
  assert.equal(isClaimed(key), false);
  assert.equal(await pendingAccount(backend), key);
  // Another tab, or this one after a reload, picks it up as well.
  pendingAccountUsed();
  assert.equal(await pendingAccount(backend), key);
  assert.deepEqual(removals(), []);
});

test('the same person signing in twice stays signed in, as the later sign-in', async () => {
  stored.clear();
  pendingAccountUsed();
  const { backend, signIn, removals, failing, accounts } = fakeBackend();
  const first = await pendingAccount(backend);
  const { login, answer } = heldLogin(backend, first);
  const second = await pendingAccount(backend);
  const later = heldLogin(backend, second);
  signIn(first, '@robin:example.org');
  answer({ account: '@robin:example.org', deviceId: 'NEWDEVICE', switched: false });
  await login;
  // The backend finds the account here already.
  const robin = { account: '@robin:example.org', deviceId: 'NEWDEVICE' };
  later.answer({ ...robin, switched: true });
  assert.deepEqual(await later.login, { ...robin, switched: false });
  assert.deepEqual(removals(), []);
  // Another may still open in its place. The backend keeps an account that
  // was signed in to again.
  failing.push('conflict');
  const third = await pendingAccount(backend);
  const last = heldLogin(backend, third);
  signIn(third, '@wren:example.org', 'LATER');
  last.answer({ account: '@wren:example.org', deviceId: 'LATER', switched: false });
  await last.login;
  await settled();
  assert.deepEqual(removals(), [{ account: first, reason: 'abandonedLogin', token: true }]);
  assert.ok(accounts.has('@robin:example.org'));
  assert.equal(isClaimed(first), false);
  pageSignInsOver();
});
