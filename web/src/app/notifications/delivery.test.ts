import assert from 'node:assert/strict';
import test from 'node:test';
import { NotificationDeliveryLedger } from './delivery';

test('sound is delivered at most once per event', () => {
  const ledger = new NotificationDeliveryLedger();

  assert.equal(ledger.markSoundDelivered('$event'), true);
  assert.equal(ledger.markSoundDelivered('$event'), false);
  assert.equal(ledger.hasSoundDelivered('$event'), true);
});

test('desktop and sound delivery are tracked independently', () => {
  const ledger = new NotificationDeliveryLedger();

  assert.equal(ledger.markDesktopDelivered('$event'), true);
  assert.equal(ledger.markSoundDelivered('$event'), true);
  assert.equal(ledger.markDesktopDelivered('$event'), false);
});

test('stale delivery entries are pruned by ttl', () => {
  const ledger = new NotificationDeliveryLedger(1000);

  assert.equal(ledger.markSoundDelivered('$event', 100), true);
  assert.equal(ledger.markSoundDelivered('$event', 500), false);
  assert.equal(ledger.markSoundDelivered('$event', 1500), true);
});

test('a stored ledger remembers what the page before it announced', () => {
  const kept = new Map<string, string>();
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => {
      kept.set(key, value);
    },
  };
  const store = { key: 'deliveries', storage };
  const before = new NotificationDeliveryLedger(60_000, store);
  assert.equal(before.markSoundDelivered('$event', 100), true);
  // The page is reloaded, or replaced by another account's and back.
  const after = new NotificationDeliveryLedger(60_000, store);
  assert.equal(after.markSoundDelivered('$event', 200), false);
  assert.equal(after.markSoundDelivered('$other', 200), true);
  // Another page of the device announced one meanwhile.
  assert.equal(
    new NotificationDeliveryLedger(60_000, store).markSoundDelivered('$third', 300),
    true
  );
  assert.equal(after.markSoundDelivered('$third', 300), false);
});

test('a ledger without storage it can use keeps its records in the page', () => {
  const storage = {
    getItem: () => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    },
  };
  const ledger = new NotificationDeliveryLedger(60_000, { key: 'deliveries', storage });
  assert.equal(ledger.markSoundDelivered('$event', 100), true);
  assert.equal(ledger.markSoundDelivered('$event', 200), false);
});
