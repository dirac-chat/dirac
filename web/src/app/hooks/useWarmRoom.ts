import { useEffect } from 'react';
import { useAccount, useCommand } from '../../backend/hooks';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';

// How long the pointer or the focus rests on a room before the room is
// asked for: passing over a list of rooms asks for none of them.
const INTENT_MS = 120;
// A room that was asked for is not asked for again this soon.
const AGAIN_MS = 60_000;

const asked = new Map<string, number>();

/**
 * Tells the backend that a room is about to be opened, so that it has the
 * room's timeline ready by the time it is.
 */
export const useWarmRoom = (roomId: string, about: boolean) => {
  const account = useAccount();
  const command = useCommand();
  const [showHidden] = useSetting(settingsAtom, 'showHiddenEvents');

  useEffect(() => {
    if (!about) return undefined;
    const timer = window.setTimeout(() => {
      const key = `${account} ${roomId} ${showHidden}`;
      const last = asked.get(key);
      const now = Date.now();
      if (last !== undefined && now - last < AGAIN_MS) return;
      asked.set(key, now);
      // Opening the room works without it: a failure costs nothing.
      command('room.warm', { roomId, showHidden }).catch(() => undefined);
    }, INTENT_MS);
    return () => window.clearTimeout(timer);
  }, [about, account, command, roomId, showHidden]);
};
