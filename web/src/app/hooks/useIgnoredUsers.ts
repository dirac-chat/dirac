import { useMemo } from 'react';
import { useAccount, useStreamValue } from '../../backend/hooks';

export type IgnoredUserListContent = {
  ignored_users?: Record<string, object>;
};

export const useIgnoredUsers = (): string[] => {
  const account = useAccount();
  const content = useStreamValue('accountData', { type: 'm.ignored_user_list' }, account) as
    | IgnoredUserListContent
    | null
    | undefined;
  return useMemo(() => Object.keys(content?.ignored_users ?? {}), [content]);
};
