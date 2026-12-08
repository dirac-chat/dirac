import { useMemo } from 'react';
import { useAccount, useStreamValue } from '../../backend/hooks';

export type IgnoredUserListContent = {
  ignored_users?: Record<string, object>;
};

/**
 * The users the account ignores, and whether the list arrived: until then
 * it is empty.
 */
export const useIgnoredUsersKnown = (): [string[], boolean] => {
  const account = useAccount();
  const content = useStreamValue('accountData', { type: 'm.ignored_user_list' }, account) as
    | IgnoredUserListContent
    | null
    | undefined;
  const users = useMemo(() => Object.keys(content?.ignored_users ?? {}), [content]);
  return [users, content !== undefined];
};

export const useIgnoredUsers = (): string[] => useIgnoredUsersKnown()[0];
