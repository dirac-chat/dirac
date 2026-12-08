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

test('a reload remembers all deliveries in a busy account within the retention window', () => {
  const kept = new Map<string, string>();
  const store = {
    key: 'busy',
    storage: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => kept.set(key, value),
    },
  };
  const before = new NotificationDeliveryLedger(60_000, store);
  for (let event = 1; event <= 600; event += 1) {
    assert.equal(before.markSoundDelivered(`$message${event}`, event), true);
  }
  const after = new NotificationDeliveryLedger(60_000, store);
  assert.equal(after.markSoundDelivered('$message1', 601), false);
});

test('two tabs writing different events keep both records', () => {
  const kept = new Map<string, string>();
  let otherWrite: (() => void) | undefined;
  const store = {
    key: 'shared',
    storage: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => {
        const write = otherWrite;
        otherWrite = undefined;
        write?.();
        kept.set(key, value);
      },
    },
  };
  const first = new NotificationDeliveryLedger(60_000, store);
  const second = new NotificationDeliveryLedger(60_000, store);
  otherWrite = () => {
    second.markSoundDelivered('$second', 100);
  };
  first.markSoundDelivered('$first', 100);
  const reloaded = new NotificationDeliveryLedger(60_000, store);
  assert.equal(reloaded.markSoundDelivered('$first', 200), false);
  assert.equal(reloaded.markSoundDelivered('$second', 200), false);
});

test('account-wide records written by the previous ledger still suppress replays', () => {
  const kept = new Map([
    ['legacy', JSON.stringify({ $event: { desktopDeliveredAt: 100, soundDeliveredAt: 100 } })],
  ]);
  const ledger = new NotificationDeliveryLedger(1000, {
    key: 'legacy',
    storage: {
      getItem: (key) => kept.get(key) ?? null,
      setItem: (key, value) => kept.set(key, value),
    },
  });
  assert.equal(ledger.markDesktopDelivered('$event', 200), false);
  assert.equal(ledger.markSoundDelivered('$event', 200), false);
  assert.equal(ledger.markSoundDelivered('$event', 1200), true);
});
