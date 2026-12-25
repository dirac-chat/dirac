import { useCallback, useEffect, useRef } from 'react';
import { useSentFrom } from './useSentFrom';

/**
 * For a form whose answer is on its way while `pending`: the function returned
 * is asked as it is about to be sent. It says yes once until `pending` is over
 * again, however fast the button and Return follow each other, and lets go of
 * the focus then (`useSentFrom`).
 */
export const useSending = (pending: boolean): (() => boolean) => {
  const letGo = useSentFrom(pending);
  const sent = useRef(false);
  useEffect(() => {
    if (!pending) sent.current = false;
  }, [pending]);
  return useCallback(() => {
    if (sent.current) return false;
    sent.current = true;
    letGo();
    return true;
  }, [letGo]);
};
