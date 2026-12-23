import type { BackendClient } from '../../../backend/client';
import { onSignInsChanged } from '../../state/signIns';
import {
  KeptListing,
  ListedRoom,
  ListingIO,
  SpaceLink,
  SpaceListing,
  isRateLimit,
  listingIsDue,
  readSpaceListing,
} from './spaceTree';

/** How many spaces a sign-in asks its homeserver about at the same time. */
const MOST_AT_ONCE = 4;

/** The longest a browser timer waits; longer ones fire at once. */
const MOST_TIMER_MS = 2 ** 31 - 1;

const NO_ROOMS: ReadonlyMap<string, ListedRoom> = new Map();
/** Of a space not asked about yet. */
const UNREAD: SpaceListing = { rooms: NO_ROOMS, complete: false, loading: true };
/** Of a space that lists nothing: there is nothing to ask. */
const EMPTY: SpaceListing = { rooms: NO_ROOMS, complete: true, loading: false };

// What is equal keeps its identity, so that nothing renders for it.

export const sameList = <T>(a: readonly T[], b: readonly T[]): boolean =>
  a.length === b.length && a.every((item, index) => item === b[index]);

export const sameFields = <T extends object>(a: T, b: T): boolean => {
  const keys = Object.keys(a) as Array<keyof T>;
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
};

const keepRooms = (
  last: ReadonlyMap<string, ListedRoom>,
  next: ReadonlyMap<string, ListedRoom>
): ReadonlyMap<string, ListedRoom> => {
  let same = last.size === next.size;
  const rooms = new Map<string, ListedRoom>();
  next.forEach((room, id) => {
    const old = last.get(id);
    const kept = old && sameFields(old, room) ? old : room;
    if (kept !== old) same = false;
    rooms.set(id, kept);
  });
  return same ? last : rooms;
};

/** Tries that fail for the same reason say the same. */
const sameProblem = (a: unknown, b: unknown): boolean =>
  a === b || (a instanceof Error && b instanceof Error && a.message === b.message);

/** An open page, as the listings see it. */
export type ListingPage = {
  /** Its spaces the account is in, in order, with all that each lists. */
  joined(): ReadonlyMap<string, readonly SpaceLink[]>;
  /** Which of `links` the account is not in, as far as its rooms are here. */
  notJoined(links: readonly SpaceLink[]): string[];
};

/** What is known of one space's listing, and the read of it that runs. */
type Entry = {
  kept?: KeptListing;
  /** The pages of a first answer that are here. */
  pages?: ReadonlyMap<string, ListedRoom>;
  problem?: unknown;
  /** What the space listed when the homeserver refused to answer. */
  refused?: ReadonlySet<string>;
  links: readonly SpaceLink[];
  reading?: AbortController;
  /** Whether a request of the read is under way: it cannot be taken back. */
  asking: boolean;
  /** Ends the read's wait after a failure; none for one the homeserver asked for. */
  wake?: () => void;
  listing: SpaceListing;
};

/** A wait of `ms` that `wake` ends early; `over` rejects once `signal` is aborted. */
const sleepFor = (ms: number, signal: AbortSignal) => {
  let wake: () => void = () => undefined;
  const over = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => wake(), Math.min(ms, MOST_TIMER_MS));
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    wake = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve();
    };
    signal.addEventListener('abort', abort, { once: true });
  });
  return { over, wake: () => wake() };
};

type Request = (params: Parameters<ListingIO['request']>[0]) => Promise<unknown>;

/** Which rooms the homeserver called spaces, kept on the device; of any shape. */
const readKnownSpaces = (key: string): string[] => {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]');
    return Array.isArray(stored)
      ? stored.filter((id): id is string => typeof id === 'string' && id.startsWith('!'))
      : [];
  } catch {
    return [];
  }
};

/**
 * The listings of the spaces one sign-in looks at, shared by every page that
 * shows them. It asks for what its open pages (`ListingPage`) show and is
 * due, and keeps the answers until the sign-in ends.
 */
export class SpaceListings {
  /** Rises with every change of a listing or of `known`. */
  revision = 0;

  /** The rooms the homeserver called spaces, joined or not. */
  known: ReadonlySet<string>;

  private readonly entries = new Map<string, Entry>();

  private readonly pages = new Map<ListingPage, { opened: boolean; listener: () => void }>();

  /** The spaces the open pages showed when they were last looked at. */
  private shown: ReadonlySet<string> = new Set();

  private looking = false;

  private closed = false;

  private readonly queue: Array<() => void> = [];

  private asking = 0;

  /** Until when the homeserver wants no request. */
  private pausedUntil = 0;

  private pause: ReturnType<typeof setTimeout> | undefined;

  private readonly storageKey: string;

  private readonly request: Request;

  constructor(account: string, request: Request) {
    this.request = request;
    this.storageKey = `spaceRooms${account}`;
    this.known = new Set(readKnownSpaces(this.storageKey));
  }

  /** The listing of a space that lists `links`. */
  of(spaceId: string, links: readonly SpaceLink[]): SpaceListing {
    return this.entries.get(spaceId)?.listing ?? (links.length > 0 ? UNREAD : EMPTY);
  }

  /** Which of a space's `links` no answer speaks of yet, unless there is a problem. */
  unanswered(spaceId: string, links: readonly SpaceLink[]): readonly SpaceLink[] {
    const entry = this.entries.get(spaceId);
    if (!entry) return links;
    const { kept, listing, problem } = entry;
    if (problem !== undefined) return [];
    return links.filter(({ roomId }) => !kept?.asked.has(roomId) && !listing.rooms.has(roomId));
  }

  open(page: ListingPage, listener: () => void): () => void {
    this.pages.set(page, { opened: true, listener });
    this.look();
    return () => {
      this.pages.delete(page);
      this.look();
    };
  }

  /**
   * Looks soon at what is to be asked or given up. Not at once: a page that
   * is mounted again in the same step neither ends a read nor begins one.
   */
  look = (): void => {
    if (this.looking || this.closed) return;
    this.looking = true;
    queueMicrotask(() => {
      this.looking = false;
      if (!this.closed) this.lookNow();
    });
  };

  private lookNow() {
    const opened = new Set<string>();
    const shown = new Map<string, { links: readonly SpaceLink[]; page: ListingPage }>();
    this.pages.forEach((state, page) => {
      page.joined().forEach((links, spaceId) => {
        if (state.opened || !this.shown.has(spaceId)) opened.add(spaceId);
        shown.set(spaceId, { links, page });
      });
      // eslint-disable-next-line no-param-reassign
      state.opened = false;
    });
    this.shown = new Set(shown.keys());

    this.entries.forEach((entry, spaceId) => {
      if (!shown.has(spaceId) && !entry.asking) entry.reading?.abort();
    });
    shown.forEach(({ links, page }, spaceId) => {
      const entry = this.entry(spaceId);
      entry.links = links;
      if (entry.reading) return;
      if (links.length === 0 && !entry.kept) {
        entry.kept = { rooms: NO_ROOMS, at: Date.now(), asked: new Set() };
        this.publish(entry);
      } else if (links.length > 0 && this.isDue(entry, opened.has(spaceId), page)) {
        this.read(spaceId, entry);
      }
    });
  }

  // eslint-disable-next-line class-methods-use-this
  private isDue(entry: Entry, opened: boolean, page: ListingPage): boolean {
    const notJoined = page.notJoined(entry.links);
    const { refused } = entry;
    if (refused) return opened || notJoined.some((roomId) => !refused.has(roomId));
    return listingIsDue(entry.kept, { now: Date.now(), opened, notJoined });
  }

  private entry(spaceId: string): Entry {
    let entry = this.entries.get(spaceId);
    if (!entry) {
      entry = { links: [], asking: false, listing: UNREAD };
      this.entries.set(spaceId, entry);
    }
    return entry;
  }

  /** Asks again for those of `spaceIds` that could not be read. */
  retry(spaceIds: Iterable<string>): void {
    if (this.closed) return;
    [...spaceIds].forEach((spaceId) => {
      const entry = this.entries.get(spaceId);
      if (!entry || entry.problem === undefined) return;
      if (entry.reading) entry.wake?.();
      else this.read(spaceId, entry);
    });
  }

  /* eslint-disable no-param-reassign */
  private read(spaceId: string, entry: Entry) {
    const controller = new AbortController();
    const { signal } = controller;
    entry.reading = controller;
    let asked: ReadonlySet<string> = new Set();
    /** A page closed since: nothing more is asked for it. */
    const goOn = () => {
      if (!this.shown.has(spaceId)) controller.abort();
      signal.throwIfAborted();
    };
    const io: ListingIO = {
      request: async (params) => {
        goOn();
        await this.turn(signal);
        // Counted from here on, until the request is over.
        entry.asking = true;
        if (!params.query.some(([name]) => name === 'from')) {
          asked = new Set(entry.links.map(({ roomId }) => roomId));
        }
        try {
          signal.throwIfAborted();
          return await this.request(params);
        } catch (error) {
          if (isRateLimit(error)) {
            const until = Date.now() + (error.matrix?.retryAfterMs ?? 0);
            this.pausedUntil = Math.max(this.pausedUntil, until);
          }
          throw error;
        } finally {
          entry.asking = false;
          this.asking -= 1;
          this.next();
        }
      },
      wait: async (ms) => {
        goOn();
        // One the homeserver asked for is not cut short.
        const askedFor = this.pausedUntil > Date.now();
        const sleep = sleepFor(ms, signal);
        if (!askedFor) entry.wake = sleep.wake;
        try {
          await sleep.over;
        } finally {
          entry.wake = undefined;
        }
      },
    };
    readSpaceListing(
      io,
      spaceId,
      {
        page: (rooms) => {
          entry.problem = undefined;
          // A read begun anew after its page was closed shows no less than before.
          if (!entry.kept) {
            entry.pages = keepRooms(
              entry.pages ?? NO_ROOMS,
              new Map([...(entry.pages ?? []), ...rooms])
            );
          }
          this.publish(entry, entry.kept ? undefined : rooms);
        },
        problem: (error) => {
          entry.problem = sameProblem(entry.problem, error) ? entry.problem : error;
          this.publish(entry);
        },
      },
      signal
    )
      .then(
        (rooms) => {
          if (signal.aborted) return;
          const last = entry.kept?.rooms ?? entry.pages ?? NO_ROOMS;
          entry.kept = { rooms: keepRooms(last, rooms), at: Date.now(), asked };
          entry.pages = undefined;
          entry.refused = undefined;
          entry.problem = undefined;
          this.publish(entry, rooms);
        },
        (error: unknown) => {
          if (signal.aborted) return;
          entry.refused = asked;
          entry.problem = sameProblem(entry.problem, error) ? entry.problem : error;
          this.publish(entry);
        }
      )
      .finally(() => {
        entry.reading = undefined;
        this.look();
      });
  }

  /** Tells the pages what `entry` shows now, with what `answer` says of its rooms. */
  private publish(entry: Entry, answer?: ReadonlyMap<string, ListedRoom>) {
    const { kept, pages, problem } = entry;
    const listing: SpaceListing = {
      rooms: kept?.rooms ?? pages ?? NO_ROOMS,
      complete: kept !== undefined,
      loading: !kept && !pages && problem === undefined,
      ...(problem === undefined ? {} : { problem }),
    };
    const learned = answer !== undefined && this.learn(answer);
    const changed = !sameFields(entry.listing, listing);
    if (changed) entry.listing = listing;
    if (!changed && !learned) return;
    this.revision += 1;
    [...this.pages.values()].forEach(({ listener }) => listener());
  }
  /* eslint-enable no-param-reassign */

  /** Keeps which of `rooms` are spaces. Whether that is news. */
  private learn(rooms: ReadonlyMap<string, ListedRoom>): boolean {
    const wrong = [...rooms.values()].filter(
      ({ roomId, isSpace }) => isSpace !== this.known.has(roomId)
    );
    if (wrong.length === 0) return false;
    // Another tab may have learned of others meanwhile.
    const known = new Set([...this.known, ...readKnownSpaces(this.storageKey)]);
    wrong.forEach(({ roomId, isSpace }) => {
      if (isSpace) known.add(roomId);
      else known.delete(roomId);
    });
    this.known = known;
    try {
      window.localStorage.setItem(this.storageKey, JSON.stringify([...known]));
    } catch {
      // Storage full or unavailable: known until the page closes.
    }
    return true;
  }

  /** Waits until a request may go. */
  private turn(signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      let go: () => void = () => undefined;
      const giveUp = () => {
        this.queue.splice(this.queue.indexOf(go), 1);
        reject(signal.reason);
      };
      go = () => {
        signal.removeEventListener('abort', giveUp);
        resolve();
      };
      signal.addEventListener('abort', giveUp, { once: true });
      this.queue.push(go);
      this.next();
    });
  }

  private next() {
    if (this.pause !== undefined || this.queue.length === 0) return;
    const left = this.pausedUntil - Date.now();
    if (left > 0) {
      this.pause = setTimeout(() => {
        this.pause = undefined;
        this.next();
      }, Math.min(left, MOST_TIMER_MS));
      return;
    }
    while (this.asking < MOST_AT_ONCE && this.queue.length > 0) {
      this.asking += 1;
      this.queue.shift()?.();
    }
  }

  /** The sign-in ended: nothing is asked, shown or written down for it any more. */
  close(): void {
    this.closed = true;
    this.entries.forEach((entry) => entry.reading?.abort());
    if (this.pause !== undefined) clearTimeout(this.pause);
  }
}

type OfSignIn = {
  client: BackendClient;
  account: string;
  signIn: string | undefined;
  listings: SpaceListings;
};
let signIns: OfSignIn[] = [];

/** The listings of one sign-in of `account`, the same for every page. */
export const listingsOf = (
  client: BackendClient,
  account: string,
  signIn: string | undefined
): SpaceListings => {
  const found = signIns.find(
    (one) => one.client === client && one.account === account && one.signIn === signIn
  );
  if (found) return found.listings;
  const listings = new SpaceListings(account, (params) =>
    client.request('raw.request', params, account, { signIn })
  );
  signIns.push({ client, account, signIn, listings });
  return listings;
};

/** Forgets the listings of a sign-in that ended, and those of its account that name none. */
export const forgetListings = (account: string, signIn: string | undefined): void => {
  const ended = (one: OfSignIn) =>
    one.account === account &&
    (signIn === undefined || one.signIn === undefined || one.signIn === signIn);
  signIns.filter(ended).forEach(({ listings }) => listings.close());
  signIns = signIns.filter((one) => !ended(one));
};

onSignInsChanged(({ ended }) =>
  ended.forEach(({ account, signIn }) => forgetListings(account, signIn))
);
