import { useCallback, useEffect, useRef } from 'react';

interface ThrottleOptions {
  /** The least time between two calls, in milliseconds. */
  wait?: number;
  /** Changes nothing: the first call always runs at once. */
  immediate?: boolean;
}

/**
 * `callback`, called at once and then not again for `wait`; at the end of the
 * wait it is called with the newest arguments. That last call is dropped when
 * the component unmounts first.
 */
export function useThrottle<T extends unknown[]>(
  callback: (...args: T) => void,
  options: ThrottleOptions
): (...args: T) => void {
  const { wait } = options;
  const timer = useRef<number>(undefined);
  const newest = useRef<() => void>(undefined);

  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      timer.current = undefined;
    },
    []
  );

  return useCallback(
    (...args) => {
      newest.current = () => callback(...args);
      if (timer.current !== undefined) return;
      timer.current = window.setTimeout(() => {
        // The wait is over first: a callback that throws must not hold it.
        timer.current = undefined;
        newest.current?.();
      }, wait);
      callback(...args);
    },
    [callback, wait]
  );
}
