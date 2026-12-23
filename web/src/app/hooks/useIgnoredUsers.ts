import { useMemo } from 'react';
import { useAccount, useStreamValue } from '../../backend/hooks';
import { isUserId } from '../utils/matrix';

export type IgnoredUserListContent = { ignored_users?: Record<string, object> };

/** The users the account ignores, and whether the backend has said who. */
export const useIgnoredUsersKnown = (): [string[], boolean] => {
  // `null` for an account that never ignored anyone.
  const content = useStreamValue('accountData', { type: 'm.ignored_user_list' }, useAccount()) as
    | IgnoredUserListContent
    | null
    | undefined;
  const users = useMemo(
    // Any client may have written it: what is not a user ID is left out.
    () => Object.keys(content?.ignored_users ?? {}).filter(isUserId),
    [content]
  );
  return [users, content !== undefined];
};

/** The users the account ignores; nobody until the backend has said. */
export const useIgnoredUsers = (): string[] => useIgnoredUsersKnown()[0];
