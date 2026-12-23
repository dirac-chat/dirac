import { useStreamStatus } from '../../backend/hooks';
import { AccountDataEvent } from '../../types/matrix/accountData';

const useAnswered = (account: string, type: AccountDataEvent): boolean =>
  useStreamStatus('accountData', { type }, account) !== 'loading';

/**
 * Whether it is known where the account's spaces stand on the rail. The
 * rooms alone are known a moment earlier, and without the rest every space
 * would show there, those within a space too, in no order of the user's.
 */
export const useRailKnown = (account: string): boolean => {
  const rooms = useStreamStatus('rooms', {}, account) !== 'loading';
  const spaces = useStreamStatus('spaces', {}, account) !== 'loading';
  const order = useAnswered(account, AccountDataEvent.CinnySpaces);
  return rooms && spaces && order;
};

/**
 * Whether it is known also where its rooms stand: in a space, pinned. What
 * is muted is kept on the device.
 */
export const useListsKnown = (account: string): boolean => {
  const rail = useRailKnown(account);
  const pinned = useAnswered(account, AccountDataEvent.DiracPinnedRooms);
  return rail && pinned;
};
