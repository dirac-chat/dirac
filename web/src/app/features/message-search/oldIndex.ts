/**
 * The directory of the index the web client kept itself, in the origin's
 * private file system, before the backend kept one.
 */
export const OLD_INDEX_DIRECTORY = '.dirac-msg-index';

/** How it went: gone (or never there), still held open, or not to be done here. */
export type Removal = 'removed' | 'held' | 'unsupported';

type Root = { removeEntry(name: string, options: { recursive: boolean }): Promise<void> };

/** Deletes the old index's files from `root`, the origin's private file system. */
export const removeOldIndexFrom = async (
  root: (() => Promise<Root>) | undefined
): Promise<Removal> => {
  if (!root) return 'unsupported';
  try {
    await (await root()).removeEntry(OLD_INDEX_DIRECTORY, { recursive: true });
    return 'removed';
  } catch (error) {
    return (error as { name?: string })?.name === 'NotFoundError' ? 'removed' : 'held';
  }
};

/**
 * Tries `remove` until the old index is gone: a tab of an older version may
 * hold its files open for as long as it runs. `done` is called once it is
 * gone; nothing is recorded where it cannot be done. Returns what stops the
 * tries.
 */
export const keepRemoving = (
  remove: () => Promise<Removal>,
  done: () => void,
  waitMs: number
): (() => void) => {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = () => {
    remove().then((removal) => {
      if (stopped) return;
      if (removal === 'removed') done();
      else if (removal === 'held') timer = setTimeout(attempt, waitMs);
    });
  };
  attempt();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
};
