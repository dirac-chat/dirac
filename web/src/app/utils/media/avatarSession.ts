import type { MediaClient } from './mediaClient';
import { clearMediaCache } from '../media-cache';
import { isSignInRetired } from '../../state/signIns';

let generation = 0;
let ended = false;
let nextClient = 0;
const clients = new WeakMap<MediaClient, number>();
const blocked = new WeakSet<MediaClient>();
const blockedAccounts = new Set<string>();
const listeners = new Set<() => void>();
export const avatarGeneration = () => generation;
export const subscribeAvatarSession = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const avatarAccountScope = (mx: MediaClient) =>
  JSON.stringify([mx.getHomeserverUrl(), mx.getUserId()]);
export const avatarClientScope = (mx: MediaClient) => {
  if (mx.owner) {
    return JSON.stringify([
      'avatar',
      avatarAccountScope(mx),
      mx.owner.slot,
      mx.owner.signIn,
      generation,
    ]);
  }
  if (!clients.has(mx)) {
    nextClient += 1;
    clients.set(mx, nextClient);
  }
  return `avatar:${clients.get(mx)}:${generation}`;
};
export const avatarSessionActive = (mx: MediaClient, epoch: number) =>
  !ended &&
  epoch === generation &&
  !blocked.has(mx) &&
  !isSignInRetired(mx.owner?.signIn) &&
  !blockedAccounts.has(avatarAccountScope(mx));

const invalidate = () => {
  generation += 1;
  clearMediaCache();
  listeners.forEach((listener) => listener());
};
// Clearing one tab invalidates in-flight readers and mounted images in every tab.
const channel =
  typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined'
    ? new BroadcastChannel('dirac-avatar-session')
    : undefined;
channel?.addEventListener('message', (event) => {
  if (event.data?.type !== 'clear') {
    if (typeof event.data?.account === 'string') blockedAccounts.add(event.data.account);
    else ended = true;
  }
  invalidate();
});
export const invalidateAvatarSession = (mx?: MediaClient, broadcast = true) => {
  if (mx) blocked.add(mx);
  else ended = true;
  invalidate();
  if (broadcast)
    channel?.postMessage({ type: 'logout', account: mx ? avatarAccountScope(mx) : undefined });
};
// Publish only after the disk clear commits. Peer tabs may then reload their
// previews without reading old disk entries or treating this as a logout.
export const broadcastAvatarCacheClear = () => channel?.postMessage({ type: 'clear' });
