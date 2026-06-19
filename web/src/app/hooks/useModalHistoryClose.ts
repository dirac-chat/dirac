import { useEffect, useRef } from 'react';

const MODAL_HISTORY_TOKEN = '__diracModalHistoryToken';
const MOBILE_MODAL_HISTORY_QUERY = '(max-width: 750px), (hover: none), (pointer: coarse)';

type ModalHistoryState = {
  [MODAL_HISTORY_TOKEN]?: string;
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

export const useModalHistoryClose = (scope: string, onClose: () => void, enabled = true): void => {
  const onCloseRef = useRef(onClose);
  const tokenRef = useRef<string | null>(null);

  onCloseRef.current = onClose;

  useEffect(() => {
    if (!enabled || !shouldUseModalHistory()) return undefined;

    const token = createModalHistoryToken(scope);
    tokenRef.current = token;
    openModalTokens.push(token);
    const currentState =
      window.history.state && typeof window.history.state === 'object' ? window.history.state : {};

    window.history.pushState(
      {
        ...currentState,
        [MODAL_HISTORY_TOKEN]: token,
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

    return () => {
      window.removeEventListener('popstate', handlePopState);

      const stackIndex = openModalTokens.indexOf(token);
      if (stackIndex >= 0) openModalTokens.splice(stackIndex, 1);

      if (tokenRef.current !== token) return;
      tokenRef.current = null;

      const state = window.history.state as ModalHistoryState | null;
      if (state?.[MODAL_HISTORY_TOKEN] === token) {
        window.history.back();
      }
    };
  }, [scope, enabled]);
};
