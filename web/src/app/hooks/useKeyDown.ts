import { useEffect, useEffectEvent } from 'react';

/**
 * Calls `callback` for every key pressed in `target`, after the fields in it.
 * The callback may be a new one in each render.
 */
export const useKeyDown = (target: Window, callback: (evt: KeyboardEvent) => void): void => {
  const tell = useEffectEvent(callback);

  useEffect(() => {
    const handleKeyDown = (evt: KeyboardEvent) => tell(evt);
    target.addEventListener('keydown', handleKeyDown);
    return () => target.removeEventListener('keydown', handleKeyDown);
  }, [target]);
};
