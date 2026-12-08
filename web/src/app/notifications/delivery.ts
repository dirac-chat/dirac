export type NotificationDeliveryRecord = {
  desktopDeliveredAt?: number;
  soundDeliveredAt?: number;
};

/** Where a ledger keeps its records between page loads. */
export type DeliveryStore = {
  key: string;
  storage: Pick<Storage, 'getItem' | 'setItem'>;
};

/** How many events a stored ledger remembers at most: the newest. */
const STORED_KEPT = 500;

const deliveredAt = (record: NotificationDeliveryRecord) =>
  Math.max(record.desktopDeliveredAt ?? 0, record.soundDeliveredAt ?? 0);

/**
 * Which events a notification or a sound went out for, so that an event is
 * announced once. With a `store`, the records outlast the page: an event
 * announced before a reload, or by a page that was replaced (another account
 * opened and this one again), is not announced again on this device.
 */
export class NotificationDeliveryLedger {
  private readonly deliveries = new Map<string, NotificationDeliveryRecord>();

  private readonly ttlMs: number;

  private readonly store?: DeliveryStore;

  constructor(ttlMs?: number, store?: DeliveryStore) {
    this.ttlMs = ttlMs ?? 60 * 60 * 1000;
    this.store = store;
    this.load();
  }

  private load() {
    if (!this.store) return;
    try {
      const stored = JSON.parse(this.store.storage.getItem(this.store.key) ?? '{}');
      if (!stored || typeof stored !== 'object') return;
      Object.entries(stored as Record<string, NotificationDeliveryRecord>).forEach(
        ([eventId, record]) => {
          if (record && typeof record === 'object') this.deliveries.set(eventId, record);
        }
      );
    } catch {
      // Unreadable or unavailable storage: the page's own records only.
    }
  }

  private save() {
    if (!this.store) return;
    const newest = [...this.deliveries.entries()]
      .sort(([, a], [, b]) => deliveredAt(b) - deliveredAt(a))
      .slice(0, STORED_KEPT);
    try {
      this.store.storage.setItem(this.store.key, JSON.stringify(Object.fromEntries(newest)));
    } catch {
      // Storage full or unavailable: this page still remembers.
    }
  }

  private prune(now: number) {
    this.deliveries.forEach((record, eventId) => {
      const at = deliveredAt(record);
      if (at > 0 && now - at > this.ttlMs) {
        this.deliveries.delete(eventId);
      }
    });
  }

  /** Records from other pages of this device that came since. */
  private refresh() {
    if (!this.store) return;
    this.load();
  }

  markDesktopDelivered(eventId: string, now = Date.now()): boolean {
    this.refresh();
    this.prune(now);
    const record = this.deliveries.get(eventId);
    if (record?.desktopDeliveredAt) return false;

    this.deliveries.set(eventId, {
      ...record,
      desktopDeliveredAt: now,
    });
    this.save();

    return true;
  }

  markSoundDelivered(eventId: string, now = Date.now()): boolean {
    this.refresh();
    this.prune(now);
    const record = this.deliveries.get(eventId);
    if (record?.soundDeliveredAt) return false;

    this.deliveries.set(eventId, {
      ...record,
      soundDeliveredAt: now,
    });
    this.save();

    return true;
  }

  hasSoundDelivered(eventId: string): boolean {
    this.refresh();
    this.prune(Date.now());
    return !!this.deliveries.get(eventId)?.soundDeliveredAt;
  }

  hasDesktopDelivered(eventId: string): boolean {
    this.refresh();
    this.prune(Date.now());
    return !!this.deliveries.get(eventId)?.desktopDeliveredAt;
  }
}

const deliveryKey = (account: string) => `notificationDeliveries:${account}`;

/** The ledger of the events announced to an account on this device. */
export const accountDeliveryLedger = (account: string): NotificationDeliveryLedger => {
  let storage: Storage | undefined;
  try {
    storage = window.localStorage;
  } catch {
    storage = undefined;
  }
  return new NotificationDeliveryLedger(
    24 * 60 * 60 * 1000,
    storage ? { key: deliveryKey(account), storage } : undefined
  );
};

/** Forgets which events were announced to an account that signed out. */
export const forgetNotificationDeliveries = (account: string) => {
  try {
    window.localStorage.removeItem(deliveryKey(account));
  } catch {
    // Nothing stored.
  }
};
