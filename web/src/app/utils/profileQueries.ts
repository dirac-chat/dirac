import { QueryClient } from '@tanstack/react-query';
import { MatrixClient, UserEvent, UserEventHandlerMap } from 'matrix-js-sdk';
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
// Query entries outlive their views. Keep one SDK subscription per client until
// session invalidation, so changes while a profile is closed still update it.
const subscriptions = new Map<MatrixClient, () => void>();
export const ensureProfileUpdates = (mx: MatrixClient) => {
  if (subscriptions.has(mx)) return;
  const avatar: UserEventHandlerMap[UserEvent.AvatarUrl] = (_event, user) => {
    if (profileQueries.getQueryState(profileKey(mx, user.userId)))
      updateUserProfile(mx, user.userId, { avatarUrl: user.avatarUrl });
  };
  const name: UserEventHandlerMap[UserEvent.DisplayName] = (_event, user) => {
    if (profileQueries.getQueryState(profileKey(mx, user.userId)))
      updateUserProfile(mx, user.userId, { displayName: user.displayName });
  };
  mx.on(UserEvent.AvatarUrl, avatar);
  mx.on(UserEvent.DisplayName, name);
  subscriptions.set(mx, () => {
    mx.removeListener(UserEvent.AvatarUrl, avatar);
    mx.removeListener(UserEvent.DisplayName, name);
  });
};
subscribeAvatarSession(() => {
  subscriptions.forEach((unsubscribe) => unsubscribe());
  subscriptions.clear();
  profileQueries.clear();
});
