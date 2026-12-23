import { useCallback, useEffect, useRef } from 'react';
import { mobileOrTablet } from '../../utils/user-agent';

/**
 * A form that is sent lets go of the focus, so that a phone's keyboard makes
 * room, and its fields cannot be used while the answer is on its way. Once it
 * can be used again (`pending` is over: refused, or given up), what the form
 * was sent from has the focus back, for the keyboard and a screen reader to
 * go on from there. Not on a phone, where the keyboard would cover what is
 * said. The function returned is called as the form is sent.
 */
export const useSentFrom = (pending: boolean): (() => void) => {
  const from = useRef<HTMLElement | undefined>(undefined);
  useEffect(() => {
    if (pending) return;
    const element = from.current;
    from.current = undefined;
    if (!element?.isConnected) return;
    // Somewhere else by now: it stays there.
    if (document.activeElement && document.activeElement !== document.body) return;
    element.focus();
  }, [pending]);
  return useCallback(() => {
    const { activeElement } = document;
    if (!(activeElement instanceof HTMLElement)) return;
    from.current = mobileOrTablet() ? undefined : activeElement;
    activeElement.blur();
  }, []);
};
