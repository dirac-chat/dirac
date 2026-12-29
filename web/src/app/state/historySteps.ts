import { isCurrentEntry } from './accountSwitch';

/*
 * Going through the history is asynchronous, and the browser arrives at an
 * entry before the app shows it. Back to an entry of another account is even
 * several steps: the router sends the browser back to where it was, and there
 * again once that account can be shown. An address written meanwhile lands in
 * whichever entry the browser is at: it takes the place of the one the person
 * goes back to, which is then gone.
 *
 * So an address waits for the step that is on its way:
 * - A new one until the browser stands still. It goes on top of what shows.
 * - One in the place of the page that is open until the step is over. If that
 *   page was left by then, there is nothing left to put right.
 */

type RouterState = {
  location: { key: string };
  navigation: { location?: unknown };
  blockers: ReadonlyMap<string, { state: string }>;
};
type SteppedRouter = {
  state: RouterState;
  subscribe: (listener: (state: RouterState) => void) => () => void;
};
type RouterNavigate = (...args: unknown[]) => Promise<void>;

// A browser that does not take a step must not hold up the app for good.
const LOST_STEP_MS = 10_000;

let shownKey: (() => string) | undefined;

/** Whether the browser is at the entry that the app shows, and not on its way past it. */
export const atShownEntry = (): boolean => !shownKey || isCurrentEntry(shownKey());

/**
 * The router's `navigate`, which waits for steps through the history. Given to
 * it once the router follows the history itself: it hears of a step first.
 */
export const changeAddressBetweenSteps = (
  router: SteppedRouter,
  change: RouterNavigate
): RouterNavigate => {
  shownKey = () => router.state.location.key;

  const held = (state: string) =>
    [...router.state.blockers.values()].find((blocker) => blocker.state === state);

  let changed: Array<() => void> = [];
  const tell = () => {
    const told = changed;
    changed = [];
    told.forEach((resolve) => resolve());
  };

  // The step that was held back is undone with the browser's next one.
  let undoing: 'asked' | 'on its way' | undefined;
  let blocked: unknown;
  router.subscribe(() => {
    const now = held('blocked');
    if (now && now !== blocked) undoing = 'asked';
    blocked = now;
    tell();
  });
  window.addEventListener('popstate', () => {
    // The first is the step itself, which the router held back just now.
    undoing = undoing === 'asked' ? 'on its way' : undefined;
    tell();
  });

  const moves = () => undoing !== undefined || !!held('proceeding');
  const leaves = () =>
    moves() ||
    !!held('blocked') ||
    // Arrived at another entry, whose page loads first.
    (!!router.state.navigation.location && !isCurrentEntry(router.state.location.key));

  const next = () =>
    new Promise<boolean>((resolve) => {
      const lost = window.setTimeout(() => resolve(false), LOST_STEP_MS);
      changed.push(() => {
        window.clearTimeout(lost);
        resolve(true);
      });
    });
  const over = async (waits: () => boolean): Promise<void> => {
    // eslint-disable-next-line no-await-in-loop
    while (waits() && (await next()));
  };

  return (...args) => {
    // A step is asked of the browser, which takes one after the other.
    if (typeof args[0] === 'number') return change(...args);
    const inPlace = !!(args[1] as { replace?: boolean } | undefined)?.replace;
    if (!inPlace) return moves() ? over(moves).then(() => change(...args)) : change(...args);
    if (!leaves()) return change(...args);
    const { key } = router.state.location;
    return over(leaves).then(() =>
      router.state.location.key === key && isCurrentEntry(key) ? change(...args) : undefined
    );
  };
};
