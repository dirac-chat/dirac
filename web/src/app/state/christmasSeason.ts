/**
 * The Christmas theme's own clock and memory: whether there is one now, and
 * whether this device has it on. All of it goes after the season; nothing
 * else in the app knows of it but the places that import `christmas.ts`.
 */

/** The theme's last day, in the device's own time (the month counts from 0). */
const LAST_DAY = { year: 2026, month: 11, day: 26 } as const;

/** Whether the theme is on for someone who has not chosen. */
export const ON_AT_FIRST = false;

export const CHRISTMAS_KEY = 'dirac-christmas';

/** `over`: there is no theme now, and nothing to turn it on with. */
export type Christmas = 'on' | 'off' | 'over';

/** The first moment after the last day, wherever the device is. */
export const seasonEnd = (): number =>
  new Date(LAST_DAY.year, LAST_DAY.month, LAST_DAY.day + 1).getTime();

/** A timer waits no longer than this; a later end is looked at again. */
const LONGEST_WAIT = 2 ** 31 - 1;

export type ChristmasWorld = {
  now: () => number;
  storage: () => Pick<Storage, 'getItem' | 'setItem'>;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  /** Is told when the app comes back to the front. */
  onReturn: (run: () => void) => void;
  /** Is told of a key another window or tab wrote, or of null for all. */
  onStored: (run: (key: string | null) => void) => void;
  /** Shows what holds now, before anyone who subscribed hears of it. */
  show: (state: Christmas) => void;
};

export type ChristmasStore = {
  get: () => Christmas;
  subscribe: (listener: () => void) => () => void;
  turn: (on: boolean) => void;
};

export const createChristmas = (world: ChristmasWorld): ChristmasStore => {
  const listeners = new Set<() => void>();
  let timer: unknown;
  // What was chosen where nothing can be stored, for as long as this page is open.
  let unstored: boolean | undefined;

  const chosen = (): boolean => {
    if (unstored !== undefined) return unstored;
    try {
      const stored = world.storage().getItem(CHRISTMAS_KEY);
      if (stored === 'on') return true;
      if (stored === 'off') return false;
    } catch {
      // As for someone who has not chosen.
    }
    return ON_AT_FIRST;
  };

  const read = (): Christmas => {
    if (world.now() >= seasonEnd()) return 'over';
    return chosen() ? 'on' : 'off';
  };

  let state = read();
  const look = () => {
    // One timer, set anew each time: a clock put back brings the season back
    // once the app is looked at, and the timer with it.
    if (timer !== undefined) world.clearTimer(timer);
    const left = seasonEnd() - world.now();
    timer = left > 0 ? world.setTimer(look, Math.min(left, LONGEST_WAIT)) : undefined;
    const next = read();
    if (next === state) return;
    state = next;
    world.show(state);
    listeners.forEach((listener) => listener());
  };

  world.show(state);
  look();
  world.onReturn(look);
  world.onStored((key) => {
    if (key === CHRISTMAS_KEY || key === null) look();
  });

  return {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    turn: (on) => {
      try {
        world.storage().setItem(CHRISTMAS_KEY, on ? 'on' : 'off');
        unstored = undefined;
      } catch {
        unstored = on;
      }
      look();
    },
  };
};
