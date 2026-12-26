import { useCallback, useSyncExternalStore } from 'react';
import {
  avatarClientScope,
  avatarGeneration,
  subscribeAvatarSession,
} from '../utils/media/avatarSession';
import { BannerPictures, bannerPictures, watchBanner } from '../utils/media/bannerMedia';
import { usePicturesHeld } from '../state/hooks/picturesHeld';
import { useReducedMotion } from './useCachedMediaSrc';
import { useMediaClient } from './useMediaClient';

const NONE: BannerPictures = {};

/**
 * The pictures of a banner, loaded while this is rendered: the still one
 * first, then the moving one unless less motion is asked for.
 * None where pictures wait for a press.
 */
export const useBanner = (mxc: string): BannerPictures => {
  const client = useMediaClient();
  const held = usePicturesHeld();
  const moves = !useReducedMotion();
  useSyncExternalStore(subscribeAvatarSession, avatarGeneration);
  const scope = avatarClientScope(client);
  const subscribe = useCallback(
    (listener: () => void) => (held ? () => undefined : watchBanner(client, mxc, moves, listener)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a cleared cache is loaded again
    [client, mxc, moves, scope, held]
  );
  return useSyncExternalStore(subscribe, () => (held ? NONE : bannerPictures(client, mxc, moves)));
};
