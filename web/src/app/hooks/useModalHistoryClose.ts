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

/**
 * Whether Back has somewhere to go back to in the app from a history entry:
 * an earlier route the router made, or an open modal to close. An entry the
 * router did not make, such as one left from before its first redirect, is
 * not. The Android app asks this to know whether Back stays in the app.
 */
export const canGoBackInApp = (state: unknown): boolean => {
  if (!state || typeof state !== 'object') return false;
  const entry = state as ModalHistoryState & { idx?: unknown };
  return (typeof entry.idx === 'number' && entry.idx > 0) || !!entry[MODAL_HISTORY_TOKEN];
};

/** Whether a history entry is an open modal's own. */
export const isModalHistoryEntry = (state: unknown): boolean =>
  !!state && typeof state === 'object' && !!(state as ModalHistoryState)[MODAL_HISTORY_TOKEN];

let navigationPending = false;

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
  // A surface can reopen before its previous asynchronous history.back() lands.
  // Don't register a replacement token until that traversal finishes.
  const pendingPopRef = useRef<Promise<void> | null>(null);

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
        if (state?.[MODAL_HISTORY_TOKEN] === token) {
          pendingPopRef.current = new Promise<void>((resolve) => {
            window.addEventListener(
              'popstate',
              () => {
                pendingPopRef.current = null;
                resolve();
              },
              { once: true }
            );
          });
          window.history.back();
        }
      };
    };

    if (pendingPopRef.current) pendingPopRef.current.then(register);
    else register();

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [scope, enabled]);
};
