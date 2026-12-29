import { useEffect, useState } from 'react';
import { useRoomDetails } from '../../../hooks/useRoomDetails';

/** How long a room may take to say who may write in it before the box says that it cannot be sent. */
const PATIENCE_MS = 1000;

/**
 * What the box is good for: `opening` is as good as `allowed` to look at, and
 * what is sent then goes once the room is known to take it. In `drafts`
 * nothing can be sent.
 */
export type Writing = 'allowed' | 'opening' | 'drafts';

export const useWriting = (roomId: string, canSend: boolean): Writing => {
  const isKnown = useRoomDetails(roomId) !== undefined;
  const [isLate, setIsLate] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setIsLate(true), PATIENCE_MS);
    return () => window.clearTimeout(timer);
  }, []);

  if (canSend) return 'allowed';
  return isKnown || isLate ? 'drafts' : 'opening';
};
