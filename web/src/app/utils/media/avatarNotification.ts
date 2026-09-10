import type { MatrixClient } from 'matrix-js-sdk';
import { avatarMxc } from './avatarSource';
import { loadAvatarMedia, peekAvatarMedia } from './loadAvatarMedia';
import { avatarGeneration, avatarSessionActive, subscribeAvatarSession } from './avatarSession';

// Notifications are delivered immediately. A cold icon warms the cache for a
// subsequent notification; notification creation never waits on network/IDB.
export const avatarNotificationIcon = (
  mx: MatrixClient,
  source: string | undefined,
  authentication: boolean
) => {
  const generation = avatarGeneration();
  const mxc = avatarMxc(mx, source);
  const options = { size: 128, animated: false, authentication };
  if (!mxc || !avatarSessionActive(mx, generation)) return undefined;
  const blob = peekAvatarMedia(mx, mxc, options);
  if (!blob) {
    loadAvatarMedia(mx, mxc, options).catch(() => undefined);
    return undefined;
  }
  const src = URL.createObjectURL(blob);
  let released = false;
  let unsubscribe: () => void = () => undefined;
  const release = () => {
    if (released) return;
    released = true;
    URL.revokeObjectURL(src);
    unsubscribe();
  };
  unsubscribe = subscribeAvatarSession(release);
  return { src, release };
};
