import { useCallback, useEffect, useRef } from 'react';

export interface DebounceOptions {
  /** How long it has to be quiet, in milliseconds. */
  wait?: number;
  /** Changes nothing: a debounced call always waits. */
  immediate?: boolean;
}

/**
 * `callback`, called once it was quiet for `wait`, with the last arguments. A
 * call still waiting when the component unmounts is dropped.
 */
export function useDebounce<T extends unknown[]>(
  callback: (...args: T) => void,
  options?: DebounceOptions
): (...args: T) => void {
  const wait = options?.wait;
  const timer = useRef<number>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return useCallback(
    (...args) => {
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(callback, wait, ...args);
    },
    [callback, wait]
  );
}
