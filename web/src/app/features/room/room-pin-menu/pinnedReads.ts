/** One row's wait for a pinned event read on its own. */
export type PinnedRead<T> = {
  result: Promise<T>;
  /** The row left: its read is dropped if it has not started. */
  cancel: () => void;
};

export type PinnedReader<T> = {
  read: (eventId: string) => PinnedRead<T>;
  /** The menu closed: nothing waiting starts. */
  close: () => void;
};

type Waiting<T> = {
  eventId: string;
  rows: number;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
  result: Promise<T>;
};

/**
 * Reads pinned events on their own for the rows the pinned timeline did not
 * load: each event once while the menu is open, at most `limit` at a time,
 * and none for a row that left before its turn came.
 */
export const pinnedReader = <T>(
  load: (eventId: string) => Promise<T>,
  limit = 4
): PinnedReader<T> => {
  // Reads started, kept while they succeed so a row shown again reuses them.
  const started = new Map<string, Promise<T>>();
  const waiting = new Map<string, Waiting<T>>();
  let running = 0;
  let closed = false;

  const finished = () => {
    running -= 1;
    // eslint-disable-next-line no-use-before-define
    pump();
  };
  const start = (next: Waiting<T>) => {
    waiting.delete(next.eventId);
    running += 1;
    const result = load(next.eventId);
    started.set(next.eventId, result);
    result.then(next.resolve, (reason) => {
      // A failed read is tried again when a row asks again.
      started.delete(next.eventId);
      next.reject(reason);
    });
    result.catch(() => undefined).finally(finished);
  };
  const pump = () => {
    while (!closed && running < limit) {
      const next = Array.from(waiting.values()).find((entry) => entry.rows > 0);
      if (!next) return;
      start(next);
    }
  };

  const read = (eventId: string): PinnedRead<T> => {
    const known = started.get(eventId);
    if (known) return { result: known, cancel: () => undefined };
    let entry = waiting.get(eventId);
    if (!entry) {
      let resolve: (value: T) => void = () => undefined;
      let reject: (reason: unknown) => void = () => undefined;
      const result = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      entry = { eventId, rows: 0, resolve, reject, result };
      waiting.set(eventId, entry);
    }
    const mine = entry;
    mine.rows += 1;
    let cancelled = false;
    pump();
    return {
      result: mine.result,
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        mine.rows -= 1;
        if (mine.rows === 0 && waiting.get(eventId) === mine) waiting.delete(eventId);
      },
    };
  };

  return {
    read,
    close: () => {
      closed = true;
      waiting.clear();
    },
  };
};
