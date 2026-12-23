import { useMemo } from 'react';
import { useAccount, useStreamValue } from '../../backend/hooks';

const IGNORED_USER_LIST = { type: 'm.ignored_user_list' };

/**
 * The user IDs in the content of `m.ignored_user_list`, which any client may
 * have written. It asks little of an ID: a homeserver can give its users names
 * that no other allows, and whoever has one has to stay ignored too.
 */
export function ignoredUserIds(list: unknown): string[] {
  const entries = (list as { ignored_users?: unknown } | null | undefined)?.ignored_users;
  if (!entries) return [];
  return Object.keys(entries).filter((key) => key.startsWith('@') && key.includes(':'));
}

/**
 * Whom the account shown ignores, and whether that is known yet. An account
 * without a list ignores nobody, which is known as well.
 */
export function useIgnoredUsersKnown(): [users: string[], known: boolean] {
  const account = useAccount();
  const list = useStreamValue('accountData', IGNORED_USER_LIST, account);
  const users = useMemo(() => ignoredUserIds(list), [list]);
  return [users, list !== undefined];
}

/** `useIgnoredUsersKnown` where it makes no difference that it is not known yet. */
export function useIgnoredUsers(): string[] {
  const [users] = useIgnoredUsersKnown();
  return users;
}
