import { useCallback, useEffect, useRef } from 'react';

/** Whether the component is still mounted, to ask after waiting for something. */
export const useAlive = (): (() => boolean) => {
  const alive = useRef(true);

  useEffect(() => {
    // Strict mode unmounts once for trial, then mounts the same component.
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  return useCallback(() => alive.current, []);
};
