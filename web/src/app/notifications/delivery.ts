export type NotificationDeliveryRecord = {
  desktopDeliveredAt?: number;
  soundDeliveredAt?: number;
};

export class NotificationDeliveryLedger {
  private readonly deliveries = new Map<string, NotificationDeliveryRecord>();

  private readonly ttlMs: number;

  constructor(ttlMs = 60 * 60 * 1000) {
    this.ttlMs = ttlMs;
  }

  private prune(now: number) {
    this.deliveries.forEach((record, eventId) => {
      const deliveredAt = Math.max(record.desktopDeliveredAt ?? 0, record.soundDeliveredAt ?? 0);
      if (deliveredAt > 0 && now - deliveredAt > this.ttlMs) {
        this.deliveries.delete(eventId);
      }
    });
  }

  markDesktopDelivered(eventId: string, now = Date.now()): boolean {
    this.prune(now);
    const record = this.deliveries.get(eventId);
    if (record?.desktopDeliveredAt) return false;

    this.deliveries.set(eventId, {
      ...record,
      desktopDeliveredAt: now,
    });

    return true;
  }

  markSoundDelivered(eventId: string, now = Date.now()): boolean {
    this.prune(now);
    const record = this.deliveries.get(eventId);
    if (record?.soundDeliveredAt) return false;

    this.deliveries.set(eventId, {
      ...record,
      soundDeliveredAt: now,
    });

    return true;
  }

  hasSoundDelivered(eventId: string): boolean {
    return !!this.deliveries.get(eventId)?.soundDeliveredAt;
  }

  hasDesktopDelivered(eventId: string): boolean {
    return !!this.deliveries.get(eventId)?.desktopDeliveredAt;
  }
}

