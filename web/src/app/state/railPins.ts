import { AccountDataEvent, DiracPinnedSpacesContent } from '../../types/matrix/accountData';

/**
 * The spaces an account keeps on the rail while its group is collapsed. The
 * account's data holds them (`chat.dirac.pinned_spaces`), so every device
 * shows the same ones. What the user changed here and the homeserver does not
 * have yet is kept on this device, shown at once, and sent until it arrives.
 * Kept by space ID: one left or taken off the rail simply shows nowhere, and
 * one whose account has not listed its spaces yet stays pinned.
 */
export const RAIL_PINS_PREFIX = 'railPinnedSpaces';

type PinStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export type RailPinsIo = {
  /** The account's entry as the homeserver has it now; `{}` while there is none. */
  read: () => Promise<DiracPinnedSpacesContent>;
  write: (content: DiracPinnedSpacesContent) => Promise<unknown>;
};

type Change = { pinned: boolean; sent: boolean };
export type PinChanges = ReadonlyMap<string, Change>;

const RETRY_FIRST = 30_000;
const RETRY_LONGEST = 600_000;
/** How long a sent change waits for the sync to bring it back. */
const ECHO_WAIT = 15_000;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];

export const pinnedSpaceIds = (content: unknown): string[] =>
  strings(isObject(content) ? content.room_ids : undefined);

/** The pins as they stand once `changes` are made to them. */
export const withPinChanges = (pins: Iterable<string>, changes: PinChanges): Set<string> => {
  const next = new Set(pins);
  changes.forEach(({ pinned }, spaceId) => {
    if (pinned) next.add(spaceId);
    else next.delete(spaceId);
  });
  return next;
};

const browserStorage = (): PinStorage | undefined => {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
};

export class RailPins {
  private readonly key: string;

  private readonly storage: PinStorage | undefined;

  private changes: PinChanges = new Map();

  /** The account's pins as last seen, for the moment before they are read. */
  private seen: readonly string[] = [];

  private readonly listeners = new Set<() => void>();

  private sending: Promise<void> | undefined;

  private retry: ReturnType<typeof setTimeout> | undefined;

  private retryAfter = RETRY_FIRST;

  private echo: ReturnType<typeof setTimeout> | undefined;

  private stopped = false;

  constructor(account: string, storage: PinStorage | undefined = browserStorage()) {
    this.key = `${RAIL_PINS_PREFIX}${account}`;
    this.storage = storage;
    this.load();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getChanges = (): PinChanges => this.changes;

  /** The account's pins as last seen on this device. */
  lastSeen = (): readonly string[] => this.seen;

  /** The account's data says `pins`: a sent change it answers is done. */
  settle = (pins: readonly string[]): void => {
    const moved = pins.join('\n') !== this.seen.join('\n');
    this.seen = [...pins];
    const held = new Set(pins);
    const left = new Map(
      [...this.changes].filter(
        ([spaceId, change]) => !change.sent || held.has(spaceId) !== change.pinned
      )
    );
    if (left.size !== this.changes.size) this.put(left);
    else if (moved) this.save();
  };

  set = (spaceId: string, pinned: boolean, io: RailPinsIo): Promise<void> => {
    this.put(new Map(this.changes).set(spaceId, { pinned, sent: false }));
    return this.send(io);
  };

  /** Sends what the homeserver does not have yet; one send at a time. */
  send = (io: RailPinsIo): Promise<void> => {
    this.stopped = false;
    clearTimeout(this.retry);
    this.sending ??= this.sendAll(io).finally(() => {
      this.sending = undefined;
    });
    return this.sending;
  };

  /** Tries no more until the next `send`; what is unsent stays kept. */
  stop = (): void => {
    this.stopped = true;
    clearTimeout(this.retry);
  };

  private async sendAll(io: RailPinsIo): Promise<void> {
    try {
      for (;;) {
        const unsent = new Map([...this.changes].filter(([, change]) => !change.sent));
        if (unsent.size === 0) break;
        // Built on what the homeserver has now, so that a pin another device
        // made meanwhile stays.
        // eslint-disable-next-line no-await-in-loop
        const content = await io.read();
        const before = pinnedSpaceIds(content);
        const after = withPinChanges(before, unsent);
        if (after.size !== before.length || before.some((id) => !after.has(id))) {
          // eslint-disable-next-line no-await-in-loop
          await io.write({ ...content, room_ids: [...after] });
        }
        this.markSent(unsent);
      }
      this.retryAfter = RETRY_FIRST;
    } catch {
      if (this.stopped) return;
      this.retry = setTimeout(() => {
        this.send(io);
      }, this.retryAfter);
      this.retryAfter = Math.min(this.retryAfter * 2, RETRY_LONGEST);
    }
  }

  private markSent(unsent: PinChanges): void {
    const next = new Map(this.changes);
    const held = new Set(this.seen);
    unsent.forEach((change, spaceId) => {
      // Changed again meanwhile: the new change is still to be sent.
      if (next.get(spaceId) !== change) return;
      if (held.has(spaceId) === change.pinned) next.delete(spaceId);
      else next.set(spaceId, { ...change, sent: true });
    });
    this.put(next);
    if (![...next.values()].some((change) => change.sent)) return;
    // The homeserver has it. Should the sync never say so, because another
    // device took it back at once, the account's own copy counts again.
    clearTimeout(this.echo);
    this.echo = setTimeout(() => {
      this.put(new Map([...this.changes].filter(([, change]) => !change.sent)));
    }, ECHO_WAIT);
  }

  private put(changes: PinChanges): void {
    this.changes = changes;
    if (![...changes.values()].some((change) => change.sent)) clearTimeout(this.echo);
    this.save();
    this.listeners.forEach((listener) => listener());
  }

  private load(): void {
    try {
      const stored: unknown = JSON.parse(this.storage?.getItem(this.key) ?? 'null');
      if (Array.isArray(stored)) {
        // Pins from when they were kept on the device alone.
        this.changes = new Map(strings(stored).map((id) => [id, { pinned: true, sent: false }]));
      } else if (isObject(stored)) {
        this.seen = strings(stored.pins);
        this.changes = new Map(
          Object.entries(isObject(stored.changes) ? stored.changes : {})
            .filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')
            .map(([id, pinned]) => [id, { pinned, sent: false }])
        );
      }
    } catch {
      // Storage unavailable or not ours: the account's data says it all.
    }
  }

  private save(): void {
    const unsent = [...this.changes].filter(([, change]) => !change.sent);
    try {
      if (unsent.length === 0 && this.seen.length === 0) this.storage?.removeItem(this.key);
      else {
        this.storage?.setItem(
          this.key,
          JSON.stringify({
            pins: this.seen,
            changes: Object.fromEntries(unsent.map(([id, { pinned }]) => [id, pinned])),
          })
        );
      }
    } catch {
      // Kept for this page only.
    }
  }
}

const kept = new Map<string, RailPins>();

/** The pins of one sign-in, the same object for as long as the page lives. */
export const railPinsOf = (account: string, signIn: string | undefined): RailPins => {
  const key = JSON.stringify([account, signIn]);
  const known = kept.get(key);
  if (known) return known;
  const made = new RailPins(account);
  kept.set(key, made);
  return made;
};

/** The homeserver's side of the pins, through `raw.request` and `account.setData`. */
export const railPinsIo = (
  backend: {
    raw: (method: 'GET', path: string) => Promise<unknown>;
    setAccountData: (type: string, content: DiracPinnedSpacesContent) => Promise<unknown>;
  },
  account: string
): RailPinsIo => ({
  read: async () => {
    try {
      const content = await backend.raw(
        'GET',
        `/_matrix/client/v3/user/${encodeURIComponent(account)}/account_data/${
          AccountDataEvent.DiracPinnedSpaces
        }`
      );
      return isObject(content) ? content : {};
    } catch (error) {
      // An account that never pinned a space has no such data.
      if ((error as { matrix?: { status?: number } } | null)?.matrix?.status === 404) return {};
      throw error;
    }
  },
  write: (content) => backend.setAccountData(AccountDataEvent.DiracPinnedSpaces, content),
});
