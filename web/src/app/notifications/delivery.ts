export type NotificationDeliveryRecord = {
  desktopDeliveredAt?: number;
  soundDeliveredAt?: number;
};

type Channel = keyof NotificationDeliveryRecord;
type DeliveryStorage = Pick<Storage, 'getItem' | 'setItem'> &
  Partial<Pick<Storage, 'key' | 'length' | 'removeItem'>>;

/** Where a ledger keeps its records between page loads. */
export type DeliveryStore = { key: string; storage: DeliveryStorage };

const HOUR = 60 * 60 * 1000;
export const DELIVERY_RETENTION_MS = 24 * HOUR;
const recordPrefix = (key: string) => `notificationDeliveryRecords:${encodeURIComponent(key)}:`;
const recordKey = (key: string, eventId: string, channel: Channel) =>
  `${recordPrefix(key)}${encodeURIComponent(eventId)}:${channel}`;

const time = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

const storedKeys = (store: DeliveryStore): string[] => {
  const { storage, key } = store;
  const prefix = recordPrefix(key);
  const keys: string[] = [];
  for (let index = 0; index < (storage.length ?? 0); index += 1) {
    const stored = storage.key?.(index);
    if (stored?.startsWith(prefix)) keys.push(stored);
  }
  return keys;
};

/**
 * Remembers a delivery on this page and, when available, in device storage.
 * Each event and output has its own record. A tab writes only that record,
 * so two tabs can save deliveries for different events at the same time.
 */
export class NotificationDeliveryLedger {
  private readonly deliveries = new Map<string, NotificationDeliveryRecord>();

  private readonly legacy: Record<string, NotificationDeliveryRecord>;

  private sweepAfter = 0;

  constructor(private readonly ttlMs = HOUR, private readonly store?: DeliveryStore) {
    // The earlier account-wide records still cover deliveries made in a
    // previous page load. New writes go to the individual event keys.
    this.legacy = this.loadLegacy();
  }

  private loadLegacy(): Record<string, NotificationDeliveryRecord> {
    if (!this.store) return {};
    try {
      const stored: unknown = JSON.parse(this.store.storage.getItem(this.store.key) ?? '{}');
      if (stored && typeof stored === 'object') {
        return stored as Record<string, NotificationDeliveryRecord>;
      }
    } catch {
      // Recording still works for the life of this page.
    }
    return {};
  }

  private sweep(now: number) {
    if (now < this.sweepAfter) return;
    this.sweepAfter = now + HOUR;
    this.deliveries.forEach((record, eventId) => {
      if (
        now - Math.max(record.desktopDeliveredAt ?? 0, record.soundDeliveredAt ?? 0) >
        this.ttlMs
      ) {
        this.deliveries.delete(eventId);
      }
    });
    const { store } = this;
    if (!store?.storage.removeItem) return;
    try {
      storedKeys(store).forEach((key) => {
        if (now - time(Number(store.storage.getItem(key))) > this.ttlMs) {
          store.storage.removeItem?.(key);
        }
      });
    } catch {
      // Entries past the window are also ignored on read.
    }
  }

  private hasDelivered(eventId: string, channel: Channel, now: number): boolean {
    const remembered = Math.max(
      time(this.deliveries.get(eventId)?.[channel]),
      time(this.legacy[eventId]?.[channel])
    );
    if (remembered && now - remembered <= this.ttlMs) return true;
    const { store } = this;
    if (!store) return false;
    try {
      const kept = time(Number(store.storage.getItem(recordKey(store.key, eventId, channel))));
      return kept > 0 && now - kept <= this.ttlMs;
    } catch {
      return false;
    }
  }

  private markDelivered(eventId: string, channel: Channel, now: number): boolean {
    if (this.hasDelivered(eventId, channel, now)) return false;
    this.sweep(now);
    this.deliveries.set(eventId, { ...this.deliveries.get(eventId), [channel]: now });
    const { store } = this;
    if (store) {
      try {
        store.storage.setItem(recordKey(store.key, eventId, channel), String(now));
      } catch {
        // If storage is full or unavailable, this page still remembers.
      }
    }
    return true;
  }

  markDesktopDelivered(eventId: string, now = Date.now()): boolean {
    return this.markDelivered(eventId, 'desktopDeliveredAt', now);
  }

  markSoundDelivered(eventId: string, now = Date.now()): boolean {
    return this.markDelivered(eventId, 'soundDeliveredAt', now);
  }

  hasSoundDelivered(eventId: string): boolean {
    return this.hasDelivered(eventId, 'soundDeliveredAt', Date.now());
  }

  hasDesktopDelivered(eventId: string): boolean {
    return this.hasDelivered(eventId, 'desktopDeliveredAt', Date.now());
  }
}

const deliveryKey = (account: string) => `notificationDeliveries:${account}`;

/** Remembers which events went out in the last 24 hours for this account. */
export const accountDeliveryLedger = (account: string): NotificationDeliveryLedger => {
  let storage: Storage | undefined;
  try {
    storage = window.localStorage;
  } catch {
    storage = undefined;
  }
  return new NotificationDeliveryLedger(
    DELIVERY_RETENTION_MS,
    storage ? { key: deliveryKey(account), storage } : undefined
  );
};

/** Forgets which events were announced to an account that signed out. */
export const forgetNotificationDeliveries = (account: string) => {
  try {
    const storage = window.localStorage;
    const key = deliveryKey(account);
    storage.removeItem(key);
    storedKeys({ key, storage }).forEach((entry) => storage.removeItem(entry));
  } catch {
    // Storage is unavailable.
  }
};
