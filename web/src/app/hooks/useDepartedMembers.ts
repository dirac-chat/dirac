import { useCallback, useEffect, useState } from 'react';
import { useCommand } from '../../backend/hooks';

/** `failed` with a way to try again, or undefined once they are here or nobody wants them. */
export type DepartedMembers = { state?: 'loading' | 'failed'; retry: () => void };

/**
 * Loads the room's members who left while they are `wanted`: the member list
 * is asked for without them, so a view of them has to ask. They come into the
 * room's members as any other.
 */
export const useDepartedMembers = (roomId: string, wanted: boolean): DepartedMembers => {
  const command = useCommand();
  const [attempt, setAttempt] = useState(0);
  const [ended, setEnded] = useState<{ roomId: string; attempt: number; failed: boolean }>();
  useEffect(() => {
    if (!wanted) return undefined;
    let gone = false;
    const end = (failed: boolean) => {
      if (!gone) setEnded({ roomId, attempt, failed });
    };
    command('room.loadDeparted', { roomId }).then(
      () => end(false),
      (error) => {
        console.warn('[useDepartedMembers] Could not load who left:', error);
        end(true);
      }
    );
    return () => {
      gone = true;
    };
  }, [command, roomId, wanted, attempt]);
  const retry = useCallback(() => setAttempt((last) => last + 1), []);

  if (!wanted) return { retry };
  if (ended?.roomId !== roomId || ended.attempt !== attempt) return { state: 'loading', retry };
  return { state: ended.failed ? 'failed' : undefined, retry };
};
