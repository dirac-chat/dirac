import { useEffect, useRef } from 'react';
import { NARROW_PAGE } from '../utils/textScale';

const MODAL_HISTORY_TOKEN = '__diracModalHistoryToken';
const MODAL_HISTORY_DEPTH = '__diracModalHistoryDepth';
const MOBILE_MODAL_HISTORY_QUERY = '(max-width: 750px), (hover: none), (pointer: coarse)';

type ModalHistoryState = {
  [MODAL_HISTORY_TOKEN]?: string;
  [MODAL_HISTORY_DEPTH]?: number;
};

const hasWindowHistory = (): boolean =>
  typeof window !== 'undefined' && typeof window.history?.pushState === 'function';

const shouldUseModalHistory = (): boolean =>
  hasWindowHistory() &&
  (window.matchMedia(MOBILE_MODAL_HISTORY_QUERY).matches ||
    document.documentElement.classList.contains(NARROW_PAGE));

const createModalHistoryToken = (scope: string): string =>
  `${scope}:${Date.now()}:${Math.random().toString(36).slice(2)}`;

// Every currently-open modal's token, in push order (bottom of the stack
// first). Lets a modal tell whether a popstate moved the history position back
// past itself (close) or merely popped a modal stacked above it (stay open),
// at any nesting depth.
const openModalTokens: string[] = [];

/** Whether the router made an earlier entry in this document. */
export const hasEarlierRoute = (state: unknown): boolean => {
  if (!state || typeof state !== 'object') return false;
  const { idx } = state as { idx?: unknown };
  return typeof idx === 'number' && idx > 0;
};

/** The top surface, if the current entry still belongs to it. */
export const hasOpenModalHistory = (): boolean => {
  const state = window.history.state as ModalHistoryState | null;
  const token = state?.[MODAL_HISTORY_TOKEN];
  return !!token && openModalTokens.includes(token);
};

/** Whether a history entry is an open modal's own. */
export const isModalHistoryEntry = (state: unknown): boolean =>
  !!state && typeof state === 'object' && !!(state as ModalHistoryState)[MODAL_HISTORY_TOKEN];

const topState = (): ModalHistoryState =>
  hasWindowHistory() ? (window.history.state as ModalHistoryState | null) ?? {} : {};

const pushSurfaceEntry = (token: string): void => {
  const currentState = (window.history.state ?? {}) as ModalHistoryState;
  window.history.pushState(
    {
      ...(typeof currentState === 'object' ? currentState : {}),
      [MODAL_HISTORY_TOKEN]: token,
      [MODAL_HISTORY_DEPTH]: currentState[MODAL_HISTORY_TOKEN]
        ? (currentState[MODAL_HISTORY_DEPTH] ?? 1) + 1
        : 1,
    },
    '',
    window.location.href
  );
};

// Going back over entries is asynchronous. Until it lands, whatever else
// touches the history waits for it: a surface that opens, the same one again
// or another that takes its place, whose own entry, pushed at once, would be
// the one taken off; and a new address, which would go with it.
let pendingPop: Promise<void> | null = null;
/** Whether that step is one of our own, at which no surface closes. */
let ownStep = false;

/** Runs once no step back is on its way: at once, if none is. */
const afterPendingPop = (run: () => void): void => {
  if (pendingPop) pendingPop.then(() => afterPendingPop(run));
  else run();
};

// A browser that does not take a step must not hold up the app for good. A slow
// device takes seconds over one: given up too soon, it lands later all the same
// and closes what was opened since.
const LOST_STEP_MS = 10_000;

/** Goes back over `entries` entries, then says whether that led anywhere. */
const stepBack = (entries: number, landed: (arrived: boolean) => void): void => {
  let lost: number;
  const onPop = () => {
    window.clearTimeout(lost);
    landed(true);
  };
  lost = window.setTimeout(() => {
    window.removeEventListener('popstate', onPop);
    landed(false);
  }, LOST_STEP_MS);
  window.addEventListener('popstate', onPop, { once: true });
  window.history.go(-entries);
};

/**
 * Takes entries of surfaces off the history without closing any. `count` says
 * how many, and is asked again where that led; 0 ends it.
 */
const takeEntriesOff = (count: () => number): Promise<void> => {
  pendingPop = new Promise<void>((resolve) => {
    ownStep = true;
    const next = (arrived: boolean) => {
      const entries = arrived ? count() : 0;
      if (entries > 0) {
        stepBack(entries, next);
        return;
      }
      pendingPop = null;
      ownStep = false;
      resolve();
    };
    next(true);
  });
  return pendingPop;
};

/** A surface that closed gives its entry back, and those closed below it. */
const giveEntryBack = (): void => {
  takeEntriesOff(() => {
    const token = topState()[MODAL_HISTORY_TOKEN];
    return token && !openModalTokens.includes(token) ? 1 : 0;
  });
};

let navigationPending = false;

/** Closes the open surfaces, as Back does, before committing a route navigation. */
export const navigateAfterModalHistory = (navigate: () => void): void => {
  if (navigationPending) return;
  navigationPending = true;
  afterPendingPop(() => {
    const state = topState();
    if (!state[MODAL_HISTORY_TOKEN]) {
      navigationPending = false;
      navigate();
      return;
    }
    pendingPop = new Promise<void>((resolve) => {
      stepBack(state[MODAL_HISTORY_DEPTH] ?? 1, () => {
        // Let every surface's popstate listener close its layer before routing.
        window.setTimeout(() => {
          navigationPending = false;
          pendingPop = null;
          navigate();
          resolve();
        }, 0);
      });
    });
  });
};

// While an address changes under the open surfaces, their entries are off the
// history. They go back on top once the page of the new address was drawn: it
// writes into its own entry whose it is.
let entriesOff = false;
let changes = 0;
const DRAWN_MS = 50;

const putEntriesBack = (): void => {
  entriesOff = false;
  openModalTokens.forEach(pushSurfaceEntry);
};

type RouterNavigate = (...args: unknown[]) => Promise<void>;

/**
 * Has the router change the address under the open surfaces instead of on top
 * of them. Written on top, the new address went away with a surface's entry:
 * as the surface closed in the same moment, or with the next Back.
 */
export const changeAddressUnderSurfaces = (change: RouterNavigate): RouterNavigate => {
  const changeNow = (args: unknown[]): Promise<void> => {
    const done = change(...args);
    if (!entriesOff) return done;
    changes += 1;
    const latest = changes;
    return done.finally(() => {
      window.setTimeout(() => {
        // A change that came since then puts them back.
        if (entriesOff && latest === changes) putEntriesBack();
      }, DRAWN_MS);
    });
  };
  const navigate: RouterNavigate = (...args) => {
    // A step through the history is no new address.
    if (typeof args[0] === 'number') return change(...args);
    if (pendingPop) return pendingPop.then(() => navigate(...args));
    if (!hasWindowHistory() || !hasOpenModalHistory()) return changeNow(args);
    entriesOff = true;
    return takeEntriesOff(() => {
      const state = topState();
      return state[MODAL_HISTORY_TOKEN] ? state[MODAL_HISTORY_DEPTH] ?? 1 : 0;
    }).then(() => changeNow(args));
  };
  return navigate;
};

export const useModalHistoryClose = (scope: string, onClose: () => void, enabled = true): void => {
  const onCloseRef = useRef(onClose);
  const tokenRef = useRef<string | null>(null);

  onCloseRef.current = onClose;

  useEffect(() => {
    if (!enabled || !shouldUseModalHistory()) return undefined;

    let disposed = false;
    let cleanup: (() => void) | undefined;
    const register = () => {
      if (disposed) return;
      const token = createModalHistoryToken(scope);
      tokenRef.current = token;
      openModalTokens.push(token);
      // Off the history for a moment, the surfaces go back together.
      if (!entriesOff) pushSurfaceEntry(token);

      const handlePopState = () => {
        if (tokenRef.current !== token || ownStep) return;

        // Close only when the user navigated back PAST this modal. We stay open
        // while the current history entry belongs to us or to any modal stacked
        // above us (a token pushed later, hence a higher index). This works at
        // any depth: popping a 3rd-level drawer leaves the current entry on the
        // 2nd-level one, and the 1st-level modal — whose token is below it in the
        // stack — must NOT collapse just because its token isn't current anymore.
        const state = window.history.state as ModalHistoryState | null;
        const currentToken = state?.[MODAL_HISTORY_TOKEN] ?? null;
        const myIndex = openModalTokens.indexOf(token);
        const currentIndex = currentToken ? openModalTokens.indexOf(currentToken) : -1;
        if (myIndex <= currentIndex) return;

        tokenRef.current = null;
        onCloseRef.current();
      };

      window.addEventListener('popstate', handlePopState);

      cleanup = () => {
        window.removeEventListener('popstate', handlePopState);

        const stackIndex = openModalTokens.indexOf(token);
        if (stackIndex >= 0) openModalTokens.splice(stackIndex, 1);

        if (tokenRef.current !== token) return;
        tokenRef.current = null;

        // A step on its way sees to the entries that are left.
        if (!pendingPop && topState()[MODAL_HISTORY_TOKEN] === token) giveEntryBack();
      };
    };

    afterPendingPop(register);

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [scope, enabled]);
};
