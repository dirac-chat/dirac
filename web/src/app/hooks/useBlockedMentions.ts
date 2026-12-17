import { useMemo } from 'react';
import { useAccount, useStreamValue } from '../../backend/hooks';

const EMPTY: string[] = [];

/**
 * The users blocked from triggering mentions, highlights, room mentions, or
 * keywords for the current account (synced via account data).
 */
export const useBlockedMentions = (): string[] => {
  const account = useAccount();
  const state = useStreamValue('blockedMentions', {}, account);
  return state?.users ?? EMPTY;
};

export const useBlockedMentionsSet = (): ReadonlySet<string> => {
  const users = useBlockedMentions();
  return useMemo(() => new Set(users), [users]);
};
