import type { FoundMention, Mentions } from '../../backend/protocol.gen';

/** The most events one request asks the homeserver for. */
export const PAGE_LIMIT = 100;
/** The most pages one scan asks for, however many come back empty. */
export const PAGES_PER_SCAN = 10;

/**
 * How far a look through a room's history for mentions got, and where what
 * it found is: event IDs and times, never what the messages say. Each is
 * read as it is when it is shown (`room.mention`).
 *
 * The scanned history is ONE contiguous range: `topEventId` is its newest
 * event and `tailToken` where the history below it goes on. New messages
 * extend the top; explicit scans extend the bottom. When messages arrived
 * since the last scan, every scan first HEALS the gap from the newest end
 * down to the old top (`healToken`, `pendingTopEventId`) before it goes
 * deeper, so the range is continuous again through scanning alone.
 */
export type MentionScan = {
  /** Newest first, each once. */
  found: FoundMention[];
  /** The names the scan matched besides the user ID; undefined before its first page. */
  names: string[] | undefined;
  scanned: number;
  tailToken: string | undefined;
  topEventId: string | undefined;
  healToken: string | undefined;
  pendingTopEventId: string | undefined;
  decryptionFailures: number;
  oldestScannedTs: number | undefined;
  /** Counts the pages that said what was found may read differently now. */
  changes: number;
  /**
   * What those pages named (deleted or edited) and the list has not read
   * again yet: read again, those rows alone, then cleared.
   */
  changedIds?: string[];
  /**
   * The user's room nickname the scan looked for, `''` for none; unset for
   * a scan without names, or one whose name was not known.
   */
  forName?: string;
  /**
   * The people blocked from mentioning the user when the scanned range was
   * looked through (`blockedStamp`); unset before it was stamped. A range
   * looked through while someone was blocked lacks their mentions.
   */
  blocked?: string;
  /**
   * A look through the range again that has not reached its end yet, and the
   * people blocked while it went: the next goes on from there.
   */
  again?: { scan: MentionScan; blocked?: string };
  /** The way through the history so far, while it is walked (`goOn`). */
  way?: { mark: string; steps: number; most: number };
};

const byNewest = (a: FoundMention, b: FoundMention): number => {
  if (a.ts !== b.ts) return b.ts - a.ts;
  if (a.eventId === b.eventId) return 0;
  return a.eventId < b.eventId ? 1 : -1;
};

/** The stamp of a list of people blocked from mentioning (`MentionScan.blocked`). */
export const blockedStamp = (blocked: readonly string[]): string =>
  JSON.stringify([...blocked].sort());

/**
 * The stamp of everyone in either stamp: a range looked through while
 * someone was blocked, even for a while, may lack what they mentioned.
 */
export const blockedUnion = (a: string | undefined, b: string | undefined): string | undefined => {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return blockedStamp([
    ...new Set([...(JSON.parse(a) as string[]), ...(JSON.parse(b) as string[])]),
  ]);
};

/**
 * Whether a range looked through under the stamp `before` may lack mentions
 * that count under `now`: someone blocked then is not any more.
 */
export const unblockedSince = (before: string | undefined, now: string): boolean => {
  if (before === undefined || before === now) return false;
  const still = new Set(JSON.parse(now) as string[]);
  return (JSON.parse(before) as string[]).some((user) => !still.has(user));
};

/**
 * What a look through the same range again found, added to `scan` in place:
 * what it found down to where `scan` reached (all it found when `scan`
 * reached the start), each once. Nothing found before goes.
 */
export const mergeCovered = (scan: MentionScan, again: FoundMention[]): void => {
  const floor = scan.tailToken === undefined ? -Infinity : scan.oldestScannedTs ?? Infinity;
  const added = again.filter((found) => found.ts >= floor);
  if (added.length === 0) return;
  const byId = new Map(scan.found.map((found) => [found.eventId, found]));
  added.forEach((found) => {
    if (!byId.has(found.eventId)) byId.set(found.eventId, found);
  });
  // eslint-disable-next-line no-param-reassign
  scan.found = Array.from(byId.values()).sort(byNewest);
};

export const emptyScan = (): MentionScan => ({
  found: [],
  names: undefined,
  scanned: 0,
  tailToken: undefined,
  topEventId: undefined,
  healToken: undefined,
  pendingTopEventId: undefined,
  decryptionFailures: 0,
  oldestScannedTs: undefined,
  changes: 0,
  way: undefined,
});

const sameNames = (a: string[] | undefined, b: string[]): boolean =>
  a !== undefined && a.length === b.length && a.every((name, index) => name === b[index]);

/** Takes what a page found into the scan, whatever order the pages come in. */
export const takePage = (scan: MentionScan, page: Mentions): void => {
  if (page.found.length > 0) {
    const byId = new Map(scan.found.map((found) => [found.eventId, found]));
    page.found.forEach((found) => byId.set(found.eventId, found));
    // eslint-disable-next-line no-param-reassign
    scan.found = Array.from(byId.values()).sort(byNewest);
  }
  if (page.changed.length > 0) {
    // eslint-disable-next-line no-param-reassign
    scan.changes += 1;
    // eslint-disable-next-line no-param-reassign
    scan.changedIds = [...(scan.changedIds ?? []), ...page.changed];
  }
  // eslint-disable-next-line no-param-reassign
  scan.scanned += page.scanned;
  // eslint-disable-next-line no-param-reassign
  scan.decryptionFailures += page.undecryptable;
  if (
    page.oldestTs !== undefined &&
    (scan.oldestScannedTs === undefined || page.oldestTs < scan.oldestScannedTs)
  ) {
    // eslint-disable-next-line no-param-reassign
    scan.oldestScannedTs = page.oldestTs;
  }
  // eslint-disable-next-line no-param-reassign
  scan.names = page.names;
};

/**
 * Where the history goes on after `from`. A homeserver whose places in it go
 * in a circle would be asked for ever: one passed before is a failure, not
 * the end. One place is kept to compare with, a later one each time twice as
 * many were passed, so any circle comes back to it. (The same place twice in
 * a row fails in the backend.)
 */
const goOn = (scan: MentionScan, from: string, end: string | undefined): string | undefined => {
  const way = scan.way ?? { mark: from, steps: 0, most: 1 };
  if (end !== undefined && end !== from && end === way.mark) {
    throw new Error('the homeserver gave the same place in the history again');
  }
  const steps = way.steps + 1;
  // eslint-disable-next-line no-param-reassign
  scan.way =
    end !== undefined && steps >= way.most
      ? { mark: end, steps: 0, most: way.most * 2 }
      : { ...way, steps };
  return end;
};

/** Drops what reads as no mention any more. */
export const forgetFound = (scan: MentionScan, eventId: string): void => {
  // eslint-disable-next-line no-param-reassign
  scan.found = scan.found.filter((found) => found.eventId !== eventId);
};

export type FetchMentions = (page: {
  from?: string;
  until?: string;
  limit: number;
}) => Promise<Mentions>;

export type ScanOptions = {
  /** Events to ask the homeserver for, over all pages. */
  budget: number;
  /** Whether to go deeper than the range once it is continuous. */
  extend: boolean;
  /** Whether to look first for what arrived since the last scan (it does, unless told not to). */
  newest?: boolean;
  /** False once the scan should stop between pages. */
  active: () => boolean;
  /** Called after every page, with the scan as it stands. */
  progress?: (scan: MentionScan) => void;
};

export type ScanResult = {
  /** Whether there is more history to look at. */
  hasMore: boolean;
  /** Whether the scan got anywhere: a token moved, or the range grew. */
  moved: boolean;
};

/**
 * Looks at what arrived since the last scan, bridges any gap below it, and
 * with `extend` goes deeper. A page with other names than the scan's (the
 * user was renamed) starts the scan over: what was found matched names that
 * no longer count, and what was looked at may hold the new ones.
 */
export const runScan = async (
  scan: MentionScan,
  fetchPage: FetchMentions,
  { budget: total, extend, newest = true, active, progress }: ScanOptions
): Promise<ScanResult> => {
  let budget = total;
  let pages = 0;
  let moved = false;
  const fetch = async (from: string | undefined, until: string | undefined) => {
    pages += 1;
    const page = await fetchPage({ from, until, limit: Math.min(budget, PAGE_LIMIT) });
    // A page always costs something, so that empty pages end too.
    budget -= Math.max(page.scanned, 1);
    return page;
  };
  const room = () => active() && budget > 0 && pages < PAGES_PER_SCAN;

  const first = async () => {
    const page = await fetch(undefined, undefined);
    Object.assign(scan, emptyScan());
    takePage(scan, page);
    // eslint-disable-next-line no-param-reassign
    scan.topEventId = page.newest;
    // eslint-disable-next-line no-param-reassign
    scan.tailToken = page.end;
    moved = true;
    progress?.(scan);
  };
  /** Starts over when a page matched other names: true when it did. */
  const renamed = async (page: Mentions) => {
    if (sameNames(scan.names, page.names)) return false;
    await first();
    return true;
  };

  // Not begun, or begun on an empty page and with nothing behind it: from
  // the newest end. Begun on an empty page with more behind it: the tail
  // goes on from where that page left off, and the first page with events
  // gives the range its top.
  if (scan.names === undefined || (scan.topEventId === undefined && !scan.tailToken)) {
    await first();
  } else if (newest && scan.topEventId !== undefined && scan.healToken === undefined) {
    // What arrived since the last scan, down to its top: when it is all in
    // one page the range just moves its top up; otherwise a gap is bridged
    // below.
    const page = await fetch(undefined, scan.topEventId);
    if (!sameNames(scan.names, page.names)) {
      await first();
    } else {
      takePage(scan, page);
      if (page.reached || page.end === undefined) {
        // eslint-disable-next-line no-param-reassign
        if (page.scanned > 0 && page.newest) scan.topEventId = page.newest;
      } else {
        // eslint-disable-next-line no-param-reassign
        scan.healToken = page.end;
        // eslint-disable-next-line no-param-reassign
        scan.pendingTopEventId = page.newest;
        // eslint-disable-next-line no-param-reassign
        scan.way = undefined;
      }
      moved = moved || page.scanned > 0;
      progress?.(scan);
    }
  }

  // Heal: bridge any gap between the newest end and the old top before
  // going deeper. Resumes across scans via `healToken`.
  while (room() && scan.healToken) {
    // eslint-disable-next-line no-await-in-loop
    const page = await fetch(scan.healToken, scan.topEventId);
    // A rename starts the scan over, and it has no gap to heal.
    // eslint-disable-next-line no-await-in-loop
    if (!(await renamed(page))) {
      takePage(scan, page);
      if (page.reached || page.end === undefined) {
        // eslint-disable-next-line no-param-reassign
        scan.topEventId = scan.pendingTopEventId ?? scan.topEventId;
        // eslint-disable-next-line no-param-reassign
        scan.healToken = undefined;
        // eslint-disable-next-line no-param-reassign
        scan.pendingTopEventId = undefined;
        // eslint-disable-next-line no-param-reassign
        scan.way = undefined;
      } else {
        // eslint-disable-next-line no-param-reassign
        scan.healToken = goOn(scan, scan.healToken, page.end);
      }
      moved = true;
      progress?.(scan);
    }
  }

  // Deeper, from the tail, once the range is continuous. An empty page with
  // more behind it is not the start of the history.
  while (room() && extend && !scan.healToken && scan.tailToken) {
    // eslint-disable-next-line no-await-in-loop
    const page = await fetch(scan.tailToken, undefined);
    // A rename starts the scan over, and it goes on from its first page.
    // eslint-disable-next-line no-await-in-loop
    if (!(await renamed(page))) {
      takePage(scan, page);
      // eslint-disable-next-line no-param-reassign
      scan.tailToken = goOn(scan, scan.tailToken, page.end);
      // eslint-disable-next-line no-param-reassign
      if (scan.topEventId === undefined && page.newest) scan.topEventId = page.newest;
      moved = true;
      progress?.(scan);
    }
  }

  return { hasMore: scan.healToken !== undefined || scan.tailToken !== undefined, moved };
};

export type CoverOptions = {
  /** The people blocked from mentioning now (`blockedStamp`). */
  blocked?: string;
  /** Events to ask for in each round, and rounds at most in one go. */
  budget: number;
  rounds: number;
  active: () => boolean;
};

/**
 * Looks through the range of `scan` again, from where the last look at it got
 * to. Whether it got to its end; otherwise `scan.again` keeps the place.
 */
export const coverRange = async (
  scan: MentionScan,
  fetchPage: FetchMentions,
  { blocked, budget, rounds, active }: CoverOptions
): Promise<{ again: MentionScan; covered: boolean }> => {
  // One that went while someone was blocked who is not now lacks theirs too.
  const kept =
    scan.again && !(blocked !== undefined && unblockedSince(scan.again.blocked, blocked))
      ? scan.again
      : undefined;
  const again: MentionScan = { ...(kept?.scan ?? emptyScan()), changedIds: undefined };
  // Kept from the start: a page that fails costs only itself.
  // eslint-disable-next-line no-param-reassign
  scan.again = { scan: again, blocked: blockedUnion(kept?.blocked, blocked) };
  let covered = false;
  for (let round = 0; round < rounds && !covered; round += 1) {
    // eslint-disable-next-line no-await-in-loop
    const { hasMore, moved } = await runScan(again, fetchPage, { budget, extend: true, active });
    covered =
      !hasMore ||
      (scan.tailToken !== undefined &&
        again.oldestScannedTs !== undefined &&
        scan.oldestScannedTs !== undefined &&
        again.oldestScannedTs <= scan.oldestScannedTs);
    if (!moved || !active()) break;
  }
  // eslint-disable-next-line no-param-reassign
  if (covered) scan.again = undefined;
  return { again, covered };
};

/**
 * Runs one call at a time: a call while one runs gets that one's result,
 * when it comes, instead of starting another or returning at once.
 */
export const oneAtATime = <A extends unknown[], T>(
  run: (...args: A) => Promise<T>
): ((...args: A) => Promise<T>) => {
  let current: Promise<T> | undefined;
  return (...args: A) => {
    if (!current) {
      current = run(...args).finally(() => {
        current = undefined;
      });
    }
    return current;
  };
};

/** What one batch of an automatic scan did. */
export type ScanStep = {
  /** It got somewhere: a token moved, or the range grew. */
  moved: boolean;
  /** It found a mention not found before. */
  found: boolean;
  hasMore: boolean;
};

export type AutoScanOptions = {
  /** The first batch, and the smallest. */
  smallest: number;
  /** The largest batch. */
  largest: number;
  /** A batch slower than this halves the next. */
  slowMs: number;
  /** How many messages to look at in all; without end when left out. */
  most?: number;
  now?: () => number;
};

/**
 * Scans batch after batch until a new mention turns up, the history ends, a
 * batch gets nowhere, or `active` says to stop. Every batch here is a miss,
 * so the batch grows through empty stretches, and halves after a slow one.
 */
export const scanUntilFound = async (
  step: (batch: number, first: boolean) => Promise<ScanStep>,
  active: () => boolean,
  { smallest, largest, slowMs, most = Infinity, now = Date.now }: AutoScanOptions
): Promise<void> => {
  let batch = smallest;
  let asked = 0;
  while (active() && asked < most) {
    batch = Math.min(batch, most - asked);
    asked += batch;
    const startedAt = now();
    // eslint-disable-next-line no-await-in-loop
    const result = await step(batch, asked === batch);
    if (result.found || !result.hasMore || !result.moved) return;
    batch =
      now() - startedAt > slowMs
        ? Math.max(smallest, Math.floor(batch / 2))
        : Math.min(largest, batch * 2);
  }
};

/**
 * The mentions found by the scan and those found among the events this
 * device holds, each once, newest first. Both are where messages that
 * mentioned the user were; each row reads its message anew.
 */
export const withLoaded = (found: FoundMention[], loaded: FoundMention[]): FoundMention[] => {
  if (loaded.length === 0) return found;
  const byId = new Map(loaded.map((mention) => [mention.eventId, mention]));
  found.forEach((mention) => byId.set(mention.eventId, mention));
  return Array.from(byId.values()).sort((a, b) => b.ts - a.ts);
};
