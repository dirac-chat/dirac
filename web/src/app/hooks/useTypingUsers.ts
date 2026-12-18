import { useAccount, useStreamValue } from '../../backend/hooks';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';

const NOBODY: string[] = [];

/**
 * The users the room shows typing, as the backend decides it, in an order
 * that lasts (newcomers last): those the homeserver names until a message of
 * theirs or "Drop Typing Status", then for a moment those it stopped naming.
 * Nobody while the user hides activity, as in v1.9.3.
 */
export const useTypingUsers = (roomId: string): string[] => {
  const account = useAccount();
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  const typing = useStreamValue('typing', { roomId }, account) ?? NOBODY;
  return hideActivity ? NOBODY : typing;
};
