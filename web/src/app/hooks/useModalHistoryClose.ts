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

export const useModalHistoryClose = (
  scope: string,
  onClose: () => void,
  enabled = true
): void => {
  const onCloseRef = useRef(onClose);
  const tokenRef = useRef<string | null>(null);

  onCloseRef.current = onClose;

  useEffect(() => {
    if (!enabled || !shouldUseModalHistory()) return undefined;

    const token = createModalHistoryToken(scope);
    tokenRef.current = token;
    const currentState =
      window.history.state && typeof window.history.state === 'object'
        ? window.history.state
        : {};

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

      // Only close when this modal's token is no longer the active history
      // entry. A popstate that lands ON our token means a modal stacked above
      // us was popped (e.g. an emoji drawer opened from this one) — we are now
      // the top of the stack and must stay open so the user returns to us
      // rather than having the whole stack collapse.
      const state = window.history.state as ModalHistoryState | null;
      if (state?.[MODAL_HISTORY_TOKEN] === token) return;

      tokenRef.current = null;
      onCloseRef.current();
    };

    window.addEventListener('popstate', handlePopState);

    return () => {
      window.removeEventListener('popstate', handlePopState);

      if (tokenRef.current !== token) return;
      tokenRef.current = null;

      const state = window.history.state as ModalHistoryState | null;
      if (state?.[MODAL_HISTORY_TOKEN] === token) {
        window.history.back();
      }
    };
  }, [scope, enabled]);
};
