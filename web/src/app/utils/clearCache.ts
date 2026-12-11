import type { BackendClient } from '../../backend/client';
import type { MediaClient } from './media/mediaClient';
import { broadcastAvatarCacheClear, invalidateAvatarSession } from './media/avatarSession';
import { clearAvatarMediaStore } from './avatar-media-store';
import { clearPackMediaStore } from './pack-media-store';
import { clearNavToActivePathStore } from '../state/navToActivePath';
import { deleteLastActivePath } from '../pages/lastActivePath';

let clearing: Promise<void> | undefined;

/**
 * Clear Cache & Reload. The backend stops the account, drops what its stores
 * keep that the homeserver gives again and starts it again to sync from
 * nothing (`account.clearCache`), with the media cache, keeping the session,
 * the device's keys and the send queue with the files it has still to
 * upload. Meanwhile every page of the account shows
 * the splash over what it had open (`ClientSession`); the page is not
 * reloaded, so drafts, files staged in the composer and the outbox stay as
 * they are, in every tab. Once the backend is done, the pictures the page
 * keeps (avatars, and emoji and stickers) and where the account was in each
 * part of the app go, as before.
 *
 * Fails with the backend's reason when nothing was cleared (the homeserver
 * cannot be reached, a file is being uploaded) or when the clear did not
 * finish (the account then says so, and asking again finishes it). A clear
 * asked while one runs waits for it.
 */
export const clearCacheAndReload = (
  client: BackendClient,
  account: string,
  mediaClient?: MediaClient,
  signIn?: string
): Promise<void> => {
  if (clearing) return clearing;
  const run = async () => {
    await client.request('account.clearCache', {}, account, { signIn });
    if (mediaClient) invalidateAvatarSession(mediaClient, false);
    await Promise.all([clearAvatarMediaStore(), clearPackMediaStore()]).catch(() => undefined);
    broadcastAvatarCacheClear();
    clearNavToActivePathStore(account);
    deleteLastActivePath(account, signIn);
  };
  clearing = run().finally(() => {
    clearing = undefined;
  });
  return clearing;
};
