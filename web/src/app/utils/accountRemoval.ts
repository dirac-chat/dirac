import { AppBackend, loggedInAccounts } from '../state/backend';
import {
  clearMessageCache,
  forgetAccountMessages,
  markAccountRemoving,
  unmarkAccountRemoving,
} from '../plugins/message-cache';
import { clearAvatarMediaStore } from './avatar-media-store';
import { clearMediaCache } from './media-cache';
import { clearPackMediaStore } from './pack-media-store';
import { purgeJournal } from '../state/outbox/journal';
import { forgetMentionScans } from '../hooks/useRoomMentions';
import { queryClient } from '../state/queryClient';
import { dropSearchCache } from '../features/message-search/searchKeys';
import { deleteLastActivePath } from '../pages/lastActivePath';
import { announceSessionLeft } from './sessionLeft';
import { forgetEncUrlPreview } from '../state/encUrlPreview';
import { forgetHistoryShares } from '../state/historyShare';

export type { SessionLeft } from './sessionLeft';
export { onSessionLeft } from './sessionLeft';

/**
 * Logs an account out and deletes what this device stored for it. The
 * backend ends the session and deletes its own stores; what the UI keeps
 * outside the backend is cleared once no account is left. A removal that
 * fails leaves the account listed, to try again.
 */
export const removeAccount = async (backend: AppBackend, account: string): Promise<void> => {
  const userId = backend.accounts.all().find((a) => a.account === account)?.userId ?? undefined;
  // No tab keeps texts for it from here on, whether or not it has heard of
  // the removal yet.
  markAccountRemoving(account);
  const removed = await backend.client
    .request('accounts.remove', { account })
    .catch((error: unknown) => {
      unmarkAccountRemoving(account);
      throw error;
    });
  deleteLastActivePath(account);
  // Decrypted text the Recent Mentions menu kept for it.
  forgetMentionScans(account);
  // Messages it had not handed to the backend yet, files included.
  await purgeJournal(account).catch(() => undefined);
  // What its searches found must not show to the next account.
  dropSearchCache(queryClient, account);
  // The texts of deleted messages it kept, which are its own.
  forgetAccountMessages(account);
  // Its answer about link previews in encrypted rooms.
  forgetEncUrlPreview(account);
  // What came of its invites' history keys.
  forgetHistoryShares(account);
  if (!removed.sessionEnded) {
    announceSessionLeft({ account, userId, neverReached: removed.neverReached });
  }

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
