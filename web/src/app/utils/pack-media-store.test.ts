import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isWithinEntryBudget,
  computeEvictions,
  computeSweepDeletions,
  shouldRefreshLastUsed,
  getPackMedia,
  putPackMedia,
  sweepPackMedia,
  clearPackMediaStore,
  MAX_ENTRY_BYTES,
  MAX_TOTAL_BYTES,
  LAST_USED_WRITE_THROTTLE_MS,
  SWEEP_MIN_AGE_MS,
} from './pack-media-store';

// --- Pure decision logic ---------------------------------------------------
// These exercise the budget/eviction/sweep decisions with plain fixtures —
// no IndexedDB, real or fake, is needed for any of this: the functions under
// test take and return plain data.

test('isWithinEntryBudget accepts at the cap and rejects over it', () => {
  assert.equal(isWithinEntryBudget(MAX_ENTRY_BYTES, MAX_ENTRY_BYTES), true);
  assert.equal(isWithinEntryBudget(MAX_ENTRY_BYTES - 1, MAX_ENTRY_BYTES), true);
  assert.equal(isWithinEntryBudget(MAX_ENTRY_BYTES + 1, MAX_ENTRY_BYTES), false);
});

test('computeEvictions evicts nothing when the new total still fits', () => {
  const entries = [
    { key: 'a', bytes: 10 },
    { key: 'b', bytes: 10 },
  ];
  assert.deepEqual(computeEvictions(entries, 20, 5, 100), []);
});

test('computeEvictions evicts the oldest entries first until back under budget', () => {
  // oldest-first order matters: 'a' is oldest, 'c' is newest.
  const entries = [
    { key: 'a', bytes: 10 },
    { key: 'b', bytes: 10 },
    { key: 'c', bytes: 10 },
  ];
  // current total 30, incoming 15, budget 40 -> need to free at least 5.
  // Evicting 'a' alone frees 10, bringing the total to 35 <= 40.
  assert.deepEqual(computeEvictions(entries, 30, 15, 40), ['a']);
});

test('computeEvictions evicts multiple entries when one is not enough', () => {
  const entries = [
    { key: 'a', bytes: 5 },
    { key: 'b', bytes: 5 },
    { key: 'c', bytes: 5 },
  ];
  // current total 15, incoming 20, budget 20 -> must free 15.
  assert.deepEqual(computeEvictions(entries, 15, 20, 20), ['a', 'b', 'c']);
});

test('computeEvictions evicts everything if the incoming entry alone exceeds budget', () => {
  const entries = [{ key: 'a', bytes: 5 }];
  assert.deepEqual(computeEvictions(entries, 5, 100, 20), ['a']);
});

test('computeEvictions with no existing entries and nothing over budget evicts nothing', () => {
  assert.deepEqual(computeEvictions([], 0, 10, 100), []);
});

test('computeSweepDeletions keeps referenced keys and drops the rest (old enough)', () => {
  const now = 1_000_000_000;
  const entries = [
    { key: 'mxc://a/1', lastUsed: now - SWEEP_MIN_AGE_MS },
    { key: 'mxc://a/2', lastUsed: now - SWEEP_MIN_AGE_MS },
    { key: 'mxc://a/3', lastUsed: now - SWEEP_MIN_AGE_MS },
  ];
  const referenced = new Set(['mxc://a/1', 'mxc://a/3']);
  assert.deepEqual(computeSweepDeletions(entries, referenced, now), ['mxc://a/2']);
});

test('computeSweepDeletions deletes nothing when every key is referenced', () => {
  const now = 1_000_000_000;
  const entries = [
    { key: 'mxc://a/1', lastUsed: now - SWEEP_MIN_AGE_MS },
    { key: 'mxc://a/2', lastUsed: now - SWEEP_MIN_AGE_MS },
  ];
  const referenced = new Set(entries.map((entry) => entry.key));
  assert.deepEqual(computeSweepDeletions(entries, referenced, now), []);
});

test('computeSweepDeletions never deletes anything for an empty reference set', () => {
  // An empty set must not be treated as "nothing is referenced anymore" —
  // that would wipe the store on a transient render before packs resolve.
  const now = 1_000_000_000;
  const entries = [
    { key: 'mxc://a/1', lastUsed: now - SWEEP_MIN_AGE_MS },
    { key: 'mxc://a/2', lastUsed: now - SWEEP_MIN_AGE_MS },
  ];
  assert.deepEqual(computeSweepDeletions(entries, new Set(), now), []);
});

test('computeSweepDeletions keeps an unreferenced entry younger than the age floor', () => {
  // Defense in depth: an entry can briefly drop out of the referenced set
  // (e.g. mid pack-edit) without being deleted immediately.
  const now = 1_000_000_000;
  const entries = [
    { key: 'old-ref', lastUsed: now - SWEEP_MIN_AGE_MS },
    { key: 'old-unref', lastUsed: now - SWEEP_MIN_AGE_MS },
    { key: 'young-unref', lastUsed: now - SWEEP_MIN_AGE_MS + 1 },
  ];
  const referenced = new Set(['old-ref']);
  // 'old-unref' is both unreferenced and old enough -> deleted.
  // 'young-unref' is unreferenced but too recent -> survives regardless.
  assert.deepEqual(computeSweepDeletions(entries, referenced, now), ['old-unref']);
});

test('computeSweepDeletions respects a custom minAgeMs', () => {
  const now = 1_000_000_000;
  const entries = [{ key: 'mxc://a/1', lastUsed: now - 10 }];
  // Non-empty but non-matching reference set, so the empty-set short-circuit
  // doesn't mask what minAgeMs is actually doing.
  const referenced = new Set(['mxc://other']);
  assert.deepEqual(computeSweepDeletions(entries, referenced, now, 100), []);
  assert.deepEqual(computeSweepDeletions(entries, referenced, now, 10), ['mxc://a/1']);
});

test('shouldRefreshLastUsed is false inside the throttle window and true once it elapses', () => {
  const previousLastUsed = 1_000_000;
  assert.equal(
    shouldRefreshLastUsed(previousLastUsed, previousLastUsed, LAST_USED_WRITE_THROTTLE_MS),
    false
  );
  assert.equal(
    shouldRefreshLastUsed(
      previousLastUsed,
      previousLastUsed + LAST_USED_WRITE_THROTTLE_MS - 1,
      LAST_USED_WRITE_THROTTLE_MS
    ),
    false
  );
  assert.equal(
    shouldRefreshLastUsed(
      previousLastUsed,
      previousLastUsed + LAST_USED_WRITE_THROTTLE_MS,
      LAST_USED_WRITE_THROTTLE_MS
    ),
    true
  );
});

// --- Degradation when IndexedDB is unavailable ----------------------------

test('exported store operations degrade without throwing when IndexedDB is unavailable', async () => {
  assert.equal(await getPackMedia('mxc://server/abc'), undefined);
  await assert.doesNotReject(putPackMedia('mxc://server/abc', new Blob(['x'])));
  // Oversized blob short-circuits before touching IndexedDB.
  await assert.doesNotReject(
    putPackMedia('mxc://server/big', new Blob([new Uint8Array(MAX_ENTRY_BYTES + 1)]))
  );
  await assert.doesNotReject(sweepPackMedia(new Set(['mxc://server/abc'])));
  await assert.doesNotReject(sweepPackMedia(new Set()));
  await assert.doesNotReject(clearPackMediaStore());
});

// --- Mutex resilience -------------------------------------------------

test('many concurrent mutating calls all settle instead of wedging on one failure', async () => {
  const calls = [
    putPackMedia('mxc://server/1', new Blob(['a'])),
    putPackMedia('mxc://server/2', new Blob(['b'])),
    sweepPackMedia(new Set(['mxc://server/1'])),
    clearPackMediaStore(),
    putPackMedia('mxc://server/3', new Blob(['c'])),
    getPackMedia('mxc://server/1'),
  ];
  await assert.doesNotReject(Promise.all(calls));

  // The chain must still be usable afterward — not permanently stuck.
  await assert.doesNotReject(putPackMedia('mxc://server/4', new Blob(['d'])));
  await assert.doesNotReject(clearPackMediaStore());
});
