/**
 * The queue of profile pictures whose hue is still to be read, a few at a
 * time when the page is idle. Each picture is read once per sign-in while
 * the read works; one that fails (a brief outage, a homeserver slow to
 * answer) is tried again after a while, a bounded number of times, and a
 * picture asked for again after that starts over.
 */

/** How long a picture waits after each failed read before it is tried again. */
export const HUE_RETRY_DELAYS_MS = [15_000, 60_000, 5 * 60_000];

export type HueJob = { key: string };

type Clock = {
  setTimeout: (run: () => void, ms: number) => unknown;
  now: () => number;
};

type Failed = { attempts: number; until: number };

export type HueQueue<J extends HueJob> = {
  /** Asks for the picture of `job` to be read, unless it is being read or waits for a retry. */
  request: (job: J) => void;
  /** Forgets what was asked for the keys `drop` names (a sign-in that ended). */
  drop: (drop: (key: string) => boolean) => void;
};

/**
 * `read` reads one picture and answers whether that worked; `idle` runs a
 * slice when the page has time.
 */
export const createHueQueue = <J extends HueJob>(
  read: (job: J) => Promise<boolean>,
  idle: (run: () => void) => void,
  batch: number,
  clock: Clock = { setTimeout: (run, ms) => setTimeout(run, ms), now: () => Date.now() }
): HueQueue<J> => {
  const queue = new Map<string, J>();
  /** Being read now. */
  const reading = new Set<string>();
  /** Read and failed: when to try again, and how often it failed. */
  const failed = new Map<string, Failed>();
  /** Being read when they were dropped: their outcome is not kept. */
  const dropped = new Set<string>();
  let scheduled = false;

  const schedule = () => {
    if (scheduled || !queue.size) return;
    scheduled = true;
    // eslint-disable-next-line no-use-before-define
    idle(drain);
  };

  const enqueue = (job: J) => {
    queue.set(job.key, job);
    schedule();
  };

  const settle = (job: J, ok: boolean) => {
    reading.delete(job.key);
    if (dropped.delete(job.key)) return;
    if (ok) {
      failed.delete(job.key);
      return;
    }
    const attempts = (failed.get(job.key)?.attempts ?? 0) + 1;
    const delay = HUE_RETRY_DELAYS_MS[attempts - 1];
    if (delay === undefined) {
      // Given up for now: asked for again later, it starts over.
      failed.set(job.key, { attempts, until: clock.now() });
      return;
    }
    failed.set(job.key, { attempts, until: clock.now() + delay });
    clock.setTimeout(() => {
      const entry = failed.get(job.key);
      if (entry?.attempts !== attempts || reading.has(job.key)) return;
      enqueue(job);
    }, delay);
  };

  function drain() {
    scheduled = false;
    const jobs = [...queue.values()].slice(0, batch);
    jobs.forEach((job) => {
      queue.delete(job.key);
      reading.add(job.key);
    });
    Promise.all(
      jobs.map((job) =>
        read(job).then(
          (ok) => settle(job, ok),
          () => settle(job, false)
        )
      )
    ).finally(schedule);
  }

  return {
    request: (job) => {
      if (queue.has(job.key) || (reading.has(job.key) && !dropped.has(job.key))) return;
      const entry = failed.get(job.key);
      if (entry) {
        // Waiting for its retry, which is scheduled.
        if (entry.attempts <= HUE_RETRY_DELAYS_MS.length) return;
        // Given up earlier: asked for again, after the longest wait.
        const last = HUE_RETRY_DELAYS_MS[HUE_RETRY_DELAYS_MS.length - 1];
        if (clock.now() - entry.until < last) return;
        failed.delete(job.key);
      }
      enqueue(job);
    },
    drop: (drop) => {
      [...queue.keys()].filter(drop).forEach((key) => queue.delete(key));
      [...failed.keys()].filter(drop).forEach((key) => failed.delete(key));
      [...reading].filter(drop).forEach((key) => dropped.add(key));
    },
  };
};
