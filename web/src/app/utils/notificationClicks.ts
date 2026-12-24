/**
 * Follows the clicks on the notifications the desktop app shows. The app
 * keeps each click until the page says that it opened it, and hands one that
 * no page did to the next page: a page that is about to be loaded again still
 * hears of a click, and may even open it, but goes the next moment. Kept
 * apart from the shell's API so that it can be tested.
 */

/**
 * How long a page stands by a click before it says so. One that is being
 * replaced is gone by then, and the next page opens the click.
 */
export const CLICK_SETTLE_MS = 2_000;

export type ClickEvents<Click extends { id: number }> = {
  /** Follows the clicks as they come. */
  listen: (onClick: (click: Click) => void) => Promise<() => void>;
  /** The click no page said it opened. */
  waiting: () => Promise<Click | null>;
  /** Tells the app that the page opened the click. */
  opened: (id: number) => void;
  /** Follows what the user does in the page. */
  onAct: (act: () => void) => () => void;
  settleMs?: number;
};

/** The latest click this page took up: it comes by both ways, or again. */
let latest = 0;
/** Gives up telling of the click before: the app keeps only the latest. */
let forgetEarlier: (() => void) | undefined;

/** Opens a click with `open`, each once, and tells the app of it. */
export const followClicks = <Click extends { id: number }>(
  { listen, waiting, opened, onAct, settleMs = CLICK_SETTLE_MS }: ClickEvents<Click>,
  open: (click: Click) => Promise<unknown> | void,
  onError: (error: unknown) => void
): (() => void) => {
  const take = (click: Click) => {
    if (click.id <= latest) return;
    latest = click.id;
    forgetEarlier?.();
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopActs: () => void = () => undefined;
    const end = () => {
      over = true;
      clearTimeout(timer);
      stopActs();
    };
    const tell = () => {
      if (over) return;
      end();
      opened(click.id);
    };
    forgetEarlier = end;
    // A user who does something there goes on from the click: opened again
    // later, it would take them back.
    stopActs = onAct(tell);
    Promise.resolve(open(click))
      .catch(onError)
      .then(() => {
        if (!over) timer = setTimeout(tell, settleMs);
      });
  };

  let stop: (() => void) | undefined;
  let stopped = false;
  listen(take)
    .then(async (unlisten) => {
      if (stopped) {
        unlisten();
        return;
      }
      stop = unlisten;
      const before = await waiting();
      // Stopped meanwhile, the next follower asks for it.
      if (before && !stopped) take(before);
    })
    .catch(onError);
  return () => {
    stopped = true;
    stop?.();
  };
};
