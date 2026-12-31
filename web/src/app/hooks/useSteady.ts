import { useCallback, useInsertionEffect, useRef } from 'react';

/**
 * One function for good, which does what the newest `act` does. For what is
 * handed to a part that would be drawn again for a new one. The parts below may
 * call it from their layout effects on, not while they are drawn.
 */
export const useSteady = <A extends unknown[], R>(act: (...args: A) => R): ((...args: A) => R) => {
  const newest = useRef(act);
  useInsertionEffect(() => {
    newest.current = act;
  });
  return useCallback((...args: A) => newest.current(...args), []);
};
