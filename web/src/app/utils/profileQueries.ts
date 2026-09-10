import { QueryClient } from '@tanstack/react-query';
import type { MatrixClient } from 'matrix-js-sdk';
import { avatarClientScope, subscribeAvatarSession } from './media/avatarSession';

export type UserProfile = { avatarUrl?: string; displayName?: string };
export const profileQueries = new QueryClient({
  defaultOptions: { queries: { staleTime: 5 * 60_000, gcTime: 10 * 60_000, retry: 1 } },
});
export const profileKey = (mx: MatrixClient, userId: string) => [
  avatarClientScope(mx),
  'profile',
  userId,
];
export const profileRevision = (key: readonly unknown[]) =>
  profileQueries.getQueryState(key)?.dataUpdateCount ?? 0;
export const updateUserProfile = (
  mx: MatrixClient,
  userId: string,
  patch: Partial<UserProfile>
) => {
  const key = profileKey(mx, userId);
  profileQueries.cancelQueries({ queryKey: key }).catch(() => undefined);
  const user = mx.getUser(userId);
  profileQueries.setQueryData<UserProfile>(key, (previous) => ({
    avatarUrl: user?.avatarUrl,
    displayName: user?.displayName,
    ...previous,
    ...patch,
  }));
};
subscribeAvatarSession(() => {
  profileQueries.clear();
});
