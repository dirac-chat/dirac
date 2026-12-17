import { useAccount, useStreamValue } from '../../backend/hooks';
import type { TypingShown } from '../../backend/protocol.gen';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';

const NOBODY: TypingShown = { typing: [], stopped: [] };

/**
 * Who the room shows typing, as the backend decides it: those the homeserver
 * names until a message of theirs, then for a moment those it stopped naming.
 * Nobody while the user hides activity, as in v1.9.3.
 */
export const useRoomTyping = (roomId: string): TypingShown => {
  const account = useAccount();
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  const typing = useStreamValue('typing', { roomId }, account) ?? NOBODY;
  return hideActivity ? NOBODY : typing;
};

/** The users shown typing in a room, the typing first. */
export const useTypingUsers = (roomId: string): string[] => {
  const { typing, stopped } = useRoomTyping(roomId);
  return stopped.length === 0 ? typing : [...typing, ...stopped];
};
