import { useMemo } from 'react';
import { useAccount, useStreamValue } from '../../backend/hooks';

const EMPTY: string[] = [];

/**
 * The users blocked from triggering mentions, highlights, room mentions, or
 * keywords for the current account (synced via account data).
 */
export const useBlockedMentionsKnown = (): string[] | undefined => {
  const account = useAccount();
  return useStreamValue('blockedMentions', {}, account)?.users;
};

/** `useBlockedMentionsKnown`, with nobody until the backend has said. */
export const useBlockedMentions = (): string[] => useBlockedMentionsKnown() ?? EMPTY;

export const useBlockedMentionsSet = (): ReadonlySet<string> => {
  const users = useBlockedMentions();
  return useMemo(() => new Set(users), [users]);
};
