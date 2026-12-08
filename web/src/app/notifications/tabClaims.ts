import { DELIVERY_RETENTION_MS, type NotificationDeliveryRecord } from './delivery';

const CLAIM_MS = 5000;
// Give the tab in use time to answer before another tab can start delivery.
const RESPONSE_MS = 250;
// A banner alone may take five seconds to confirm.
const OWNER_MS = 7000;

type Priority = 0 | 1 | 2;
type Contender = { tab: string; priority: Priority; delivering: boolean };
type Receipt = { finishedAt: number; outputs: NotificationDeliveryRecord };
type Signal = { event: string } & (
  | ({ kind: 'ask' | 'offer' } & Contender)
  | { kind: 'receipt'; receipt: Receipt }
  | { kind: 'left'; tab: string; receipt?: Receipt }
);

type Deliver = (
  outputs: NotificationDeliveryRecord,
  confirm: (channel: keyof NotificationDeliveryRecord, at: number) => void
) => true | void | Promise<true | void>;

const before = (first: Contender, second: Contender) => {
  if (first.delivering !== second.delivering) return first.delivering;
  return (
    first.priority < second.priority ||
    (first.priority === second.priority && first.tab < second.tab)
  );
};

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const recent = (at = 0) => at > 0 && Date.now() - at <= DELIVERY_RETENTION_MS;

/** A claim is scoped to an event. Tabs that never received it cannot win. */
export class TabClaims {
  private readonly tab = Math.random().toString(36).slice(2);

  private readonly pending = new Map<
    string,
    {
      offer: Contender;
      peers: Map<string, Contender>;
      wake?: () => void;
    }
  >();

  private readonly receipts = new Map<string, Receipt>();

  private sweepAfter = 0;

  constructor(private readonly channel: Pick<BroadcastChannel, 'onmessage' | 'postMessage'>) {
    channel.onmessage = ({ data }: MessageEvent<Signal>) => {
      const { event } = data;
      const claim = this.pending.get(event);
      switch (data.kind) {
        case 'ask': {
          const receipt = this.receipts.get(event);
          if (receipt) this.send({ kind: 'receipt', event, receipt });
          if (claim) this.send({ kind: 'offer', event, ...claim.offer });
          claim?.peers.set(data.tab, data);
          break;
        }
        case 'offer':
          claim?.peers.set(data.tab, data);
          break;
        case 'receipt':
          this.remember(event, data.receipt);
          if (data.receipt.finishedAt) claim?.wake?.();
          break;
        case 'left':
          if (data.receipt) this.remember(event, data.receipt);
          claim?.peers.delete(data.tab);
          claim?.wake?.();
          break;
        default:
          break;
      }
    };
  }

  private send(signal: Signal): boolean {
    try {
      this.channel.postMessage(signal);
      return true;
    } catch {
      return false;
    }
  }

  private remember(event: string, receipt: Receipt) {
    const now = Date.now();
    if (now >= this.sweepAfter) {
      this.sweepAfter = now + 60 * 60 * 1000;
      this.receipts.forEach(({ finishedAt, outputs }, key) => {
        if (
          now - finishedAt > CLAIM_MS &&
          !recent(outputs.desktopDeliveredAt) &&
          !recent(outputs.soundDeliveredAt)
        ) {
          this.receipts.delete(key);
        }
      });
    }
    const previous = this.receipts.get(event);
    const desktopDeliveredAt = Math.max(
      previous?.outputs.desktopDeliveredAt ?? 0,
      receipt.outputs.desktopDeliveredAt ?? 0
    );
    const soundDeliveredAt = Math.max(
      previous?.outputs.soundDeliveredAt ?? 0,
      receipt.outputs.soundDeliveredAt ?? 0
    );
    const merged = {
      finishedAt: Math.max(previous?.finishedAt ?? 0, receipt.finishedAt),
      outputs: {
        desktopDeliveredAt: recent(desktopDeliveredAt) ? desktopDeliveredAt : undefined,
        soundDeliveredAt: recent(soundDeliveredAt) ? soundDeliveredAt : undefined,
      },
    };
    this.receipts.set(event, merged);
    return merged;
  }

  private publish(event: string, receipt: Receipt) {
    // A tab may have joined the channel since the first output finished.
    this.send({ kind: 'receipt', event, receipt: this.remember(event, receipt) });
  }

  /** Returns false if this browser refused to send the claim. */
  async claim(event: string, priority: Priority, deliver: Deliver): Promise<boolean> {
    if (this.pending.has(event)) return true;
    const offer = { tab: this.tab, priority, delivering: false };
    const claim = {
      offer,
      peers: new Map<string, Contender>(),
      wake: undefined as (() => void) | undefined,
    };
    this.pending.set(event, claim);
    try {
      if (!this.send({ kind: 'ask', event, ...offer })) return false;
      await pause(RESPONSE_MS * (1 + priority));
      for (;;) {
        const receipt = this.receipts.get(event);
        if (receipt && Date.now() - receipt.finishedAt <= CLAIM_MS) return true;
        let first = offer;
        claim.peers.forEach((peer) => {
          if (before(peer, first)) first = peer;
        });
        if (first === offer) {
          offer.delivering = true;
          this.send({ kind: 'offer', event, ...offer });
          const known = receipt?.outputs ?? {};
          const handled = await deliver(
            {
              desktopDeliveredAt: recent(known.desktopDeliveredAt)
                ? known.desktopDeliveredAt
                : undefined,
              soundDeliveredAt: recent(known.soundDeliveredAt) ? known.soundDeliveredAt : undefined,
            },
            (channel, at) => this.publish(event, { finishedAt: 0, outputs: { [channel]: at } })
          );
          if (handled) this.publish(event, { finishedAt: Date.now(), outputs: {} });
          return true;
        }
        const { tab } = first;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            claim.peers.delete(tab);
            resolve();
          }, OWNER_MS);
          claim.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        claim.wake = undefined;
      }
    } finally {
      this.pending.delete(event);
      // Share partial success even if this tab must leave the other output
      // for a peer that joined while delivery was in progress.
      this.send({
        kind: 'left',
        event,
        tab: this.tab,
        receipt: offer.delivering ? this.receipts.get(event) : undefined,
      });
    }
  }
}

let claims: TabClaims | undefined;

const tabClaims = (): TabClaims | undefined => {
  if (typeof BroadcastChannel === 'undefined') return undefined;
  try {
    claims ??= new TabClaims(new BroadcastChannel('dirac-notification-claims'));
    return claims;
  } catch {
    return undefined;
  }
};

export const claimAcrossTabs = (event: string, priority: Priority, deliver: Deliver) =>
  tabClaims()?.claim(event, priority, deliver);

export type { Deliver };
