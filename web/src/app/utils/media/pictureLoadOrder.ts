/**
 * In what order timeline pictures load, and when their reduced copies are
 * made.
 *
 * A picture on screen loads at once. One that is only near the screen (see
 * `useNearViewport`) waits until no picture on screen is loading and the page
 * is idle, so it never takes bandwidth or decoding from what the user sees.
 *
 * A picture shows as soon as its original has decoded; its reduced copy
 * (see `downscaleInlineImage`) only saves memory and is made afterwards,
 * one picture at a time, while no picture is being loaded and the page is
 * idle. So making it never delays a picture coming on screen, and several
 * are never decoded and encoded at once.
 */

type Task = { run: () => Promise<void>; live: boolean };

/** A load that takes longer than this (stalled) holds others back no longer. */
export const LOAD_HOLD_MAX_MS = 15_000;

const queue: Task[] = [];
let running = false;
let loading = 0;
let loadingOnScreen = 0;
const waiting = new Set<() => void>();
let releasing = false;

const idle = (): Promise<void> =>
  new Promise((resolve) => {
    const request = (
      globalThis as {
        requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      }
    ).requestIdleCallback;
    if (typeof request === 'function') request(() => resolve(), { timeout: 1000 });
    else setTimeout(resolve, 50);
  });

const pump = async (): Promise<void> => {
  if (running) return;
  running = true;
  try {
    while (queue.length > 0 && loading === 0) {
      // eslint-disable-next-line no-await-in-loop
      await idle();
      // A picture started loading meanwhile: the last load to end resumes.
      if (loading > 0) break;
      const task = queue.shift();
      // eslint-disable-next-line no-await-in-loop
      if (task?.live) await task.run().catch(() => undefined);
    }
  } finally {
    running = false;
  }
  if (queue.length > 0 && loading === 0) pump();
};

/**
 * Lets the pictures waiting for their turn load, once no picture on screen is
 * loading and the page has been idle: the idle wait also lets the pictures
 * of a room just opened start, which all mount in the same moment.
 */
const release = async (): Promise<void> => {
  if (releasing) return;
  releasing = true;
  try {
    while (waiting.size > 0 && loadingOnScreen === 0) {
      // eslint-disable-next-line no-await-in-loop
      await idle();
      if (loadingOnScreen === 0) {
        const turns = [...waiting];
        waiting.clear();
        turns.forEach((turn) => turn());
      }
    }
  } finally {
    releasing = false;
  }
};

/**
 * Marks a picture load as under way until the returned function is called;
 * no reduced copy is made meanwhile, and while it is `onScreen`, no picture
 * near the screen starts loading.
 */
export const pictureLoadStarted = (onScreen = true): (() => void) => {
  loading += 1;
  if (onScreen) loadingOnScreen += 1;
  let ended = false;
  let lapse: ReturnType<typeof setTimeout> | undefined;
  const end = () => {
    if (ended) return;
    ended = true;
    clearTimeout(lapse);
    loading -= 1;
    if (onScreen) {
      loadingOnScreen -= 1;
      if (loadingOnScreen === 0) release();
    }
    if (loading === 0) pump();
  };
  lapse = setTimeout(end, LOAD_HOLD_MAX_MS);
  return end;
};

/**
 * Calls `turn` once a picture that is only near the screen may load: no
 * picture on screen is loading and the page is idle. The returned function
 * gives up the turn (the picture came on screen, or went).
 */
export const awaitPictureTurn = (turn: () => void): (() => void) => {
  const once = () => turn();
  waiting.add(once);
  release();
  return () => {
    waiting.delete(once);
  };
};

/**
 * Makes a reduced copy with `run` once its turn comes. The returned function
 * cancels it if it has not started (the picture went off screen, or was
 * replaced).
 */
export const queueReduction = (run: () => Promise<void>): (() => void) => {
  const task: Task = { run, live: true };
  queue.push(task);
  pump();
  return () => {
    task.live = false;
    const at = queue.indexOf(task);
    if (at >= 0) queue.splice(at, 1);
  };
};
