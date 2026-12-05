import type { BackendClient } from '../../backend/client';
import type { MediaClient } from './media/mediaClient';
import { broadcastAvatarCacheClear, invalidateAvatarSession } from './media/avatarSession';
import { clearAvatarMediaStore } from './avatar-media-store';
import { clearPackMediaStore } from './pack-media-store';
import { clearNavToActivePathStore } from '../state/navToActivePath';
import { deleteLastActivePath } from '../pages/lastActivePath';

let clearing = false;

/** Whether this page is clearing an account's cache, and reloads itself after. */
export const clearingCache = (): boolean => clearing;

/**
 * Clear Cache & Reload, as before: the pictures the page keeps (avatars, and
 * emoji and stickers) and where the account was in each part of the app go;
 * the backend drops what the account's stores keep that the homeserver gives
 * again and syncs from nothing (`account.clearCache`), keeping the session,
 * the device's keys, the send queue, drafts and settings; then the page
 * reloads. Other pages of the account reload too once they see it start
 * again (`ClientSession`).
 */
export const clearCacheAndReload = async (
  client: BackendClient,
  account: string,
  mediaClient?: MediaClient
): Promise<void> => {
  clearing = true;
  try {
    if (mediaClient) invalidateAvatarSession(mediaClient, false);
    await Promise.all([clearAvatarMediaStore(), clearPackMediaStore()]).catch(() => undefined);
    broadcastAvatarCacheClear();
    clearNavToActivePathStore(account);
    deleteLastActivePath(account);
    await client.request('account.clearCache', {}, account);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('could not clear the cache:', error);
  } finally {
    window.location.reload();
  }
};
