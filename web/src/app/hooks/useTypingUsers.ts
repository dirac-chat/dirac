import { useEffect, useReducer, useState } from 'react';
import { useAccount, useStreamValue } from '../../backend/hooks';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';
import { TypingSince, followTyping, nextLapse, shownTyping } from './typingShown';

const NOBODY: string[] = [];

/**
 * The users shown typing in a room: those the homeserver says are typing,
 * each for at most `TYPING_SHOWN_MS` after they started. Nobody while the
 * user hides activity, as in v1.9.3.
 */
export const useTypingUsers = (roomId: string): string[] => {
  const account = useAccount();
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  const typing = useStreamValue('typing', { roomId }, account) ?? NOBODY;
  const [since, setSince] = useState<{ roomId: string; since: TypingSince }>({
    roomId,
    since: new Map(),
  });
  const [ticks, tick] = useReducer((count: number) => count + 1, 0);

  useEffect(() => {
    setSince((current) => ({
      roomId,
      since: followTyping(
        current.roomId === roomId ? current.since : new Map(),
        typing,
        Date.now()
      ),
    }));
  }, [roomId, typing]);

  // Renders again when the next one lapses.
  useEffect(() => {
    const now = Date.now();
    const lapse = nextLapse(since.since, now);
    if (lapse === undefined) return undefined;
    const timer = setTimeout(tick, lapse - now);
    return () => clearTimeout(timer);
  }, [since, ticks]);

  if (hideActivity || since.roomId !== roomId) return NOBODY;
  return shownTyping(since.since, typing, Date.now());
};
