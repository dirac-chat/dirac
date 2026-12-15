import test from 'node:test';
import assert from 'node:assert/strict';
import type { Deactivated } from '../../../../backend/protocol.gen';
import { openProviderPage, outcomeOf } from './deletionOutcome';

test('only an explicit closed answer is a deletion; anything unknown or malformed is not known', () => {
  assert.deepEqual(outcomeOf({ t: 'closed', recorded: true, removed: true }), { t: 'deleted' });
  assert.deepEqual(outcomeOf({ t: 'closed', recorded: false, removed: false, error: 'x' }), {
    t: 'unrecorded',
    error: 'x',
  });
  assert.deepEqual(outcomeOf({ t: 'unknown', look: 'open' }), { t: 'unknown', look: 'open' });
  assert.deepEqual(outcomeOf(undefined), { t: 'gaveUp' });
  // A refusal says only that: never that the account was not deleted.
  assert.deepEqual(outcomeOf({ t: 'refused', reason: 'Not allowed' }), {
    t: 'refused',
    reason: 'Not allowed',
  });
  for (const odd of [
    { t: 'refused' },
    { t: 'deleted' },
    { t: 'Closed' },
    { t: 'closedLater', removed: true },
    {},
    { removed: true },
    { t: 'closed', removed: true },
    null,
  ]) {
    assert.deepEqual(
      outcomeOf((odd ?? { t: undefined }) as unknown as Deactivated),
      { t: 'unknown', look: 'unchecked' },
      JSON.stringify(odd)
    );
  }
});

test("the provider's page is recorded before it opens, and forgotten when it was declined or failed", async () => {
  const calls: string[] = [];
  const command = async (_name: string, params: { signIn: string; opening: boolean }) => {
    calls.push(`${params.signIn} ${params.opening}`);
  };
  assert.equal(await openProviderPage(command, 's1', 'https://p.example/', async () => true), true);
  assert.deepEqual(calls.splice(0), ['s1 true']);
  // Declined at the question the desktop app asks: not opened, nothing kept.
  assert.equal(
    await openProviderPage(command, 's1', 'https://p.example/', async () => false),
    false
  );
  assert.deepEqual(calls.splice(0), ['s1 true', 's1 false']);
  const failed = await openProviderPage(command, 's1', 'https://p.example/', async () => {
    throw new Error('no browser');
  });
  assert.ok(typeof failed === 'object');
  assert.deepEqual(calls.splice(0), ['s1 true', 's1 false']);
  // Not recorded: not opened at all.
  let opened = false;
  const refusing = async () => {
    throw new Error('the registry cannot be stored');
  };
  const notRecorded = await openProviderPage(refusing, 's1', 'https://p.example/', async () => {
    opened = true;
    return true;
  });
  assert.ok(typeof notRecorded === 'object');
  assert.equal(opened, false);
});
