import { useEffect, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { UserEvent, UserEventHandlerMap } from 'matrix-js-sdk';
import { useMatrixClient } from './useMatrixClient';
import {
  profileKey,
  profileQueries,
  profileRevision,
  updateUserProfile,
  UserProfile,
} from '../utils/profileQueries';
import {
  avatarGeneration,
  avatarSessionActive,
  subscribeAvatarSession,
} from '../utils/media/avatarSession';

export type { UserProfile } from '../utils/profileQueries';
export const useUserProfile = (userId: string): UserProfile => {
  const mx = useMatrixClient();
  const generation = useSyncExternalStore(subscribeAvatarSession, avatarGeneration);
  const key = profileKey(mx, userId);
  const user = mx.getUser(userId);
  const seed = { avatarUrl: user?.avatarUrl, displayName: user?.displayName };
  const { data } = useQuery(
    {
      queryKey: key,
      enabled: avatarSessionActive(mx, generation),
      queryFn: async ({ signal }) => {
        const revision = profileRevision(key);
        const info = await mx.getProfileInfo(userId);
        signal.throwIfAborted();
        if (!avatarSessionActive(mx, generation)) throw new Error('Profile session ended');
        if (revision !== profileRevision(key))
          return profileQueries.getQueryData<UserProfile>(key) ?? seed;
        return { avatarUrl: info.avatar_url, displayName: info.displayname };
      },
    },
    profileQueries
  );
  useEffect(() => {
    const avatar: UserEventHandlerMap[UserEvent.AvatarUrl] = (_event, changed) => {
      if (changed.userId === userId)
        updateUserProfile(mx, userId, { avatarUrl: changed.avatarUrl });
    };
    const name: UserEventHandlerMap[UserEvent.DisplayName] = (_event, changed) => {
      if (changed.userId === userId)
        updateUserProfile(mx, userId, { displayName: changed.displayName });
    };
    mx.on(UserEvent.AvatarUrl, avatar);
    mx.on(UserEvent.DisplayName, name);
    return () => {
      mx.removeListener(UserEvent.AvatarUrl, avatar);
      mx.removeListener(UserEvent.DisplayName, name);
    };
  }, [mx, userId]);
  return data ?? seed;
};
