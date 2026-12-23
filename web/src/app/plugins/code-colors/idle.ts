/* eslint-disable no-use-before-define */
// Work that may wait, done in slices of a few milliseconds between frames, so
// that however much of it there is, the app stays free for a touch or a key.

/** Does one small piece; true when there is more. */
export type IdleTask = () => boolean;

const SLICE_MS = 4;

const tasks = new Set<IdleTask>();
let waiting = false;

const later = (run: () => void): void => {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 200 });
  else setTimeout(run, 16);
};

const runSlice = (): void => {
  waiting = false;
  const until = performance.now() + SLICE_MS;
  while (tasks.size > 0 && performance.now() < until) {
    const [task] = tasks;
    const more = task();
    // Taken in turn, so that one long text does not hold up the others. One
    // that was stopped while it ran is gone already, and stays away.
    if (tasks.delete(task) && more) tasks.add(task);
  }
  wake();
};

const wake = (): void => {
  if (waiting || tasks.size === 0) return;
  waiting = true;
  later(runSlice);
};

/** Has a task run until it says that nothing is left; returns what stops it. */
export const whenIdle = (task: IdleTask): (() => void) => {
  tasks.add(task);
  wake();
  return () => {
    tasks.delete(task);
  };
};
