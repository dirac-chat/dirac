import { useEffect, useRef } from 'react';

const MODAL_HISTORY_TOKEN = '__diracModalHistoryToken';

type ModalHistoryState = {
  [MODAL_HISTORY_TOKEN]?: string;
};

const hasWindowHistory = (): boolean =>
  typeof window !== 'undefined' && typeof window.history?.pushState === 'function';

const createModalHistoryToken = (scope: string): string =>
  `${scope}:${Date.now()}:${Math.random().toString(36).slice(2)}`;

export const useModalHistoryClose = (scope: string, onClose: () => void): void => {
  const onCloseRef = useRef(onClose);
  const tokenRef = useRef<string | null>(null);

  onCloseRef.current = onClose;

  useEffect(() => {
    if (!hasWindowHistory()) return undefined;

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
  }, [scope]);
};
