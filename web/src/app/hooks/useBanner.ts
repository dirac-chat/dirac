import { useCallback, useSyncExternalStore } from 'react';
import {
  avatarClientScope,
  avatarGeneration,
  subscribeAvatarSession,
} from '../utils/media/avatarSession';
import { BannerPictures, bannerPictures, watchBanner } from '../utils/media/bannerMedia';
import { useReducedMotion } from './useCachedMediaSrc';
import { useMediaClient } from './useMediaClient';

/**
 * The pictures of a banner, loaded while this is rendered: the still one
 * first, then the moving one unless less motion is asked for.
 */
export const useBanner = (mxc: string): BannerPictures => {
  const client = useMediaClient();
  const moves = !useReducedMotion();
  useSyncExternalStore(subscribeAvatarSession, avatarGeneration);
  const scope = avatarClientScope(client);
  const subscribe = useCallback(
    (listener: () => void) => watchBanner(client, mxc, moves, listener),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a cleared cache is loaded again
    [client, mxc, moves, scope]
  );
  return useSyncExternalStore(subscribe, () => bannerPictures(client, mxc, moves));
};
