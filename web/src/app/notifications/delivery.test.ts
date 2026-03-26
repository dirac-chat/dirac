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
