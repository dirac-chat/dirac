import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../backend/protocol.gen';

const storage = new Map<string, string>();
const globals = globalThis as unknown as Record<string, unknown>;
globals.localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, value);
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
};
// Hues an earlier version kept per user.
storage.set('dirac.nameHues.v1:@reader:example.org', JSON.stringify([['mxc://example.org/a', 5]]));

const load = () => import('./nameHueStore');
// Sign-ins (`AccountSummary.signIn`), which hues are kept by.
const ACCOUNT = 'sign-in-reader';
const OTHER = 'sign-in-other';
const FRESH = 'sign-in-fresh';
const mxc = (i: number) => `mxc://example.org/picture${i}`;

test('remembers hues per sign-in and tells subscribers', async () => {
  const { getNameHue, setNameHue, subscribeNameHue } = await load();
  let calls = 0;
  const stop = subscribeNameHue(ACCOUNT, mxc(1), () => {
    calls += 1;
  });
  assert.equal(getNameHue(ACCOUNT, mxc(1)), undefined);
  setNameHue(ACCOUNT, mxc(1), 210);
  setNameHue(ACCOUNT, mxc(2), null);
  assert.equal(getNameHue(ACCOUNT, mxc(1)), 210);
  assert.equal(getNameHue(ACCOUNT, mxc(2)), null);
  assert.equal(getNameHue(OTHER, mxc(1)), undefined);
  assert.equal(calls, 1);
  stop();
});

test('keeps at most the limit, the least recently used going first', async () => {
  const { getNameHue, setNameHue, touchNameHue, NAME_HUE_STORE_LIMIT, forgetNameHues } =
    await load();
  forgetNameHues(ACCOUNT);
  for (let i = 0; i < NAME_HUE_STORE_LIMIT; i += 1) setNameHue(ACCOUNT, mxc(i), i % 360);
  touchNameHue(ACCOUNT, mxc(0));
  setNameHue(ACCOUNT, mxc(NAME_HUE_STORE_LIMIT), 5);
  setNameHue(ACCOUNT, mxc(NAME_HUE_STORE_LIMIT + 1), 6);
  assert.equal(getNameHue(ACCOUNT, mxc(0)), 0, 'the touched one stays');
  assert.equal(getNameHue(ACCOUNT, mxc(1)), undefined, 'the oldest goes');
  assert.equal(getNameHue(ACCOUNT, mxc(2)), undefined);
  assert.equal(getNameHue(ACCOUNT, mxc(3)), 3);
  assert.equal(getNameHue(ACCOUNT, mxc(NAME_HUE_STORE_LIMIT + 1)), 6);
});

test('writes to storage, bounded, and reads it back on a fresh start', async () => {
  const { setNameHue, flushNameHues, forgetNameHues, getNameHue, NAME_HUE_STORE_LIMIT } =
    await load();
  forgetNameHues(ACCOUNT);
  for (let i = 0; i < NAME_HUE_STORE_LIMIT + 50; i += 1) setNameHue(ACCOUNT, mxc(i), i % 360);
  flushNameHues();
  const raw = storage.get(`dirac.nameHues.v2:${ACCOUNT}`);
  assert.ok(raw);
  const stored = JSON.parse(raw) as [string, number | null][];
  assert.equal(stored.length, NAME_HUE_STORE_LIMIT);
  assert.ok(raw.length < 250_000, `the store is ${raw.length} characters`);
  // A start with an oversized store keeps only the newest entries.
  storage.set(
    `dirac.nameHues.v2:${FRESH}`,
    JSON.stringify(
      Array.from({ length: NAME_HUE_STORE_LIMIT + 10 }, (_, i) => [mxc(i), 7]).concat([
        ['bad'],
        [mxc(-1), 'red'],
      ])
    )
  );
  assert.equal(getNameHue(FRESH, mxc(9)), undefined);
  assert.equal(getNameHue(FRESH, mxc(10)), 7);
  assert.equal(getNameHue(FRESH, mxc(-1)), undefined);
});

test('forgets a sign-in entirely at sign-out', async () => {
  const { setNameHue, flushNameHues, forgetNameHues, getNameHue } = await load();
  setNameHue(ACCOUNT, mxc(1), 100);
  flushNameHues();
  forgetNameHues(ACCOUNT);
  assert.equal(storage.has(`dirac.nameHues.v2:${ACCOUNT}`), false);
  assert.equal(getNameHue(ACCOUNT, mxc(1)), undefined);
});

test('drops the hues an earlier version kept per user', async () => {
  await load();
  assert.equal(storage.has('dirac.nameHues.v1:@reader:example.org'), false);
});

test('a sign-in that ended keeps nothing, also a hue read afterward', async () => {
  const { setNameHue, getNameHue, flushNameHues } = await load();
  const { retireSignIn } = await import('../state/signIns');
  const ENDED = 'sign-in-ended-here';
  retireSignIn(ENDED);
  setNameHue(ENDED, mxc(1), 40);
  flushNameHues();
  assert.equal(getNameHue(ENDED, mxc(1)), undefined);
  assert.equal(storage.has(`dirac.nameHues.v2:${ENDED}`), false);
});

test('a tab never writes back the hues of a sign-in another tab ended', async () => {
  const { setNameHue, flushNameHues } = await load();
  const GONE = 'sign-in-removed-elsewhere';
  setNameHue(GONE, mxc(1), 120);
  setNameHue(GONE, mxc(2), 240);
  // Another tab removes the account: it records the end, then deletes the
  // stored hues; this tab has not heard of it yet.
  storage.set('dirac.endedSignIns.v1', JSON.stringify({ [GONE]: Date.now() }));
  storage.delete(`dirac.nameHues.v2:${GONE}`);
  // The page is hidden, or the write timer runs.
  flushNameHues();
  assert.deepEqual(
    [...storage.keys()].filter((key) => key.includes(GONE)),
    [],
    'nothing of it is written back'
  );
  // A later sign-in of the same user has hues of its own.
  setNameHue('sign-in-again', mxc(1), 120);
  flushNameHues();
  assert.ok(storage.has('dirac.nameHues.v2:sign-in-again'));
});

test('every tab drops the hues of a sign-in it hears ended', async () => {
  const { setNameHue, getNameHue, flushNameHues } = await load();
  const { watchSignIns } = await import('../state/signIns');
  const SIGN_IN = 'sign-in-listed';
  setNameHue(SIGN_IN, mxc(3), 300);
  flushNameHues();
  assert.ok(storage.has(`dirac.nameHues.v2:${SIGN_IN}`));
  let accounts = [
    { account: '@listed:example.org', slot: 'slot-1', signIn: SIGN_IN, phase: 'ready' },
  ] as AccountSummary[];
  let changed = () => undefined as void;
  const stop = watchSignIns(
    () => accounts,
    (listener) => {
      changed = listener;
      return () => undefined;
    }
  );
  accounts = [];
  changed();
  stop();
  assert.equal(getNameHue(SIGN_IN, mxc(3)), undefined);
  assert.equal(storage.has(`dirac.nameHues.v2:${SIGN_IN}`), false);
});

test('the hues of a sign-in that ended while no page was open go at the first look at the list', async () => {
  const { watchSignIns } = await import('../state/signIns');
  await load();
  storage.set('dirac.nameHues.v2:sign-in-closed', JSON.stringify([[mxc(1), 10]]));
  storage.set('dirac.nameHues.v2:sign-in-still', JSON.stringify([[mxc(1), 20]]));
  const listOf = (accounts: AccountSummary[]) =>
    watchSignIns(
      () => accounts,
      () => () => undefined
    )();
  // A listed account whose sign-in is not known yet: nothing is swept.
  listOf([{ account: '@still:example.org', slot: 'slot-s', phase: 'restoring' } as AccountSummary]);
  assert.ok(storage.has('dirac.nameHues.v2:sign-in-closed'));
  listOf([
    {
      account: '@still:example.org',
      slot: 'slot-s',
      signIn: 'sign-in-still',
      phase: 'ready',
    } as AccountSummary,
  ]);
  assert.equal(storage.has('dirac.nameHues.v2:sign-in-closed'), false);
  assert.ok(storage.has('dirac.nameHues.v2:sign-in-still'));
});
