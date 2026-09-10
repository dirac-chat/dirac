import type { MatrixClient } from 'matrix-js-sdk';
import { clearMediaCache } from '../media-cache';

let generation = 0;
let ended = false;
let nextClient = 0;
const clients = new WeakMap<MatrixClient, number>();
const blocked = new WeakSet<MatrixClient>();
const blockedAccounts = new Set<string>();
const listeners = new Set<() => void>();
export const avatarGeneration = () => generation;
export const subscribeAvatarSession = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const avatarClientScope = (mx: MatrixClient) => {
  if (!clients.has(mx)) {
    nextClient += 1;
    clients.set(mx, nextClient);
  }
  return `avatar:${clients.get(mx)}:${generation}`;
};
export const avatarAccountScope = (mx: MatrixClient) =>
  JSON.stringify([mx.getHomeserverUrl(), mx.getUserId()]);
export const avatarSessionActive = (mx: MatrixClient, epoch: number) =>
  !ended &&
  epoch === generation &&
  !blocked.has(mx) &&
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
  if (typeof event.data?.account === 'string') blockedAccounts.add(event.data.account);
  else ended = true;
  invalidate();
});
export const invalidateAvatarSession = (mx?: MatrixClient) => {
  if (mx) blocked.add(mx);
  else ended = true;
  invalidate();
  channel?.postMessage({ account: mx ? avatarAccountScope(mx) : undefined });
};
