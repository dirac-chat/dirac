import test from 'node:test';
import assert from 'node:assert/strict';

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
};

const load = () => import('./nameHueStore');
const ACCOUNT = '@reader:example.org';
const OTHER = '@other:example.org';
const FRESH = '@fresh:example.org';
const mxc = (i: number) => `mxc://example.org/picture${i}`;

test('remembers hues per account and tells subscribers', async () => {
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
  const raw = storage.get(`dirac.nameHues.v1:${ACCOUNT}`);
  assert.ok(raw);
  const stored = JSON.parse(raw) as [string, number | null][];
  assert.equal(stored.length, NAME_HUE_STORE_LIMIT);
  assert.ok(raw.length < 250_000, `the store is ${raw.length} characters`);
  // A start with an oversized store keeps only the newest entries.
  storage.set(
    `dirac.nameHues.v1:${FRESH}`,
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

test('forgets an account entirely at sign-out', async () => {
  const { setNameHue, flushNameHues, forgetNameHues, getNameHue } = await load();
  setNameHue(ACCOUNT, mxc(1), 100);
  flushNameHues();
  forgetNameHues(ACCOUNT);
  assert.equal(storage.has(`dirac.nameHues.v1:${ACCOUNT}`), false);
  assert.equal(getNameHue(ACCOUNT, mxc(1)), undefined);
});
