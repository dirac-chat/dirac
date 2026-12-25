import { useAccount, useStreamValue } from '../../backend/hooks';
import { useSetting } from '../state/preferences';

const NOBODY: string[] = [];

/**
 * The users the room shows typing, as the backend decides it, in an order
 * that lasts (newcomers last): those the homeserver names until a message of
 * theirs or "Dismiss typing indicator", then for a moment those it stopped naming.
 * Nobody while the user hides activity, as in v1.9.3.
 */
export const useTypingUsers = (roomId: string): string[] => {
  const account = useAccount();
  const hideActivity = !useSetting('activity')[0];
  const typing = useStreamValue('typing', { roomId }, account) ?? NOBODY;
  return hideActivity ? NOBODY : typing;
};
