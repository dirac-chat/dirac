import { useEffect, useRef } from 'react';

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
  hasWindowHistory() && window.matchMedia(MOBILE_MODAL_HISTORY_QUERY).matches;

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

let navigationPending = false;

// A surface that closed gives its entry back with an asynchronous
// history.back(). A surface opened before that lands, the same one again or
// another that takes its place, waits for it: its own entry, pushed at once,
// would be the one taken off, and it would close with it.
let pendingPop: Promise<void> | null = null;

const giveEntryBack = (): void => {
  const pop = new Promise<void>((resolve) => {
    window.addEventListener('popstate', () => resolve(), { once: true });
  });
  const landed = pop.then(() => {
    if (pendingPop === landed) pendingPop = null;
  });
  pendingPop = landed;
  window.history.back();
};

/** Consume temporary surface entries before committing a route navigation. */
export const navigateAfterModalHistory = (navigate: () => void): void => {
  if (navigationPending) return;
  const state = hasWindowHistory() ? (window.history.state as ModalHistoryState | null) : null;
  if (!state?.[MODAL_HISTORY_TOKEN]) {
    navigate();
    return;
  }

  navigationPending = true;
  window.addEventListener(
    'popstate',
    () => {
      // Let every surface's popstate listener close its layer before routing.
      window.setTimeout(() => {
        navigationPending = false;
        navigate();
      }, 0);
    },
    { once: true }
  );
  window.history.go(-(state[MODAL_HISTORY_DEPTH] ?? 1));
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
      const currentState =
        window.history.state && typeof window.history.state === 'object'
          ? window.history.state
          : {};

      window.history.pushState(
        {
          ...currentState,
          [MODAL_HISTORY_TOKEN]: token,
          [MODAL_HISTORY_DEPTH]: currentState[MODAL_HISTORY_TOKEN]
            ? (currentState[MODAL_HISTORY_DEPTH] ?? 1) + 1
            : 1,
        },
        '',
        window.location.href
      );

      const handlePopState = () => {
        if (tokenRef.current !== token) return;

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

        const state = window.history.state as ModalHistoryState | null;
        if (state?.[MODAL_HISTORY_TOKEN] === token) giveEntryBack();
      };
    };

    if (pendingPop) pendingPop.then(register);
    else register();

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [scope, enabled]);
};
