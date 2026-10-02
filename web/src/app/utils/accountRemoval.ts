import { AppBackend, loggedInAccounts } from '../state/backend';
import { clearMessageCache } from '../plugins/message-cache';
import { clearAvatarMediaStore } from './avatar-media-store';
import { clearMediaCache } from './media-cache';
import { clearPackMediaStore } from './pack-media-store';

/**
 * Logs an account out and deletes what this device stored for it. The
 * backend ends the session and deletes its own stores; what the UI keeps
 * outside the backend is cleared once no account is left.
 */
export const removeAccount = async (backend: AppBackend, account: string): Promise<void> => {
  await backend.client.request('accounts.remove', { account });

  const others = loggedInAccounts(backend.accounts.all()).filter((a) => a.account !== account);
  if (others.length > 0) return;
  // The UI's caches and settings are not kept per account yet, so they are
  // only safe to drop when nobody is left to use them.
  await clearAvatarMediaStore().catch(() => undefined);
  window.localStorage.clear();
  clearMessageCache();
  clearMediaCache();
  await clearPackMediaStore().catch(() => undefined);
};
