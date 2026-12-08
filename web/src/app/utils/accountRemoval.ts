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
import { purgeJournal, purgeSignIn } from '../state/outbox/journal';
import { forgetMentionScans } from '../hooks/useRoomMentions';
import { queryClient } from '../state/queryClient';
import { dropSearchCache } from '../features/message-search/searchKeys';
import { deleteLastActivePath } from '../pages/lastActivePath';
import { announceSessionLeft } from './sessionLeft';
import { forgetEncUrlPreview } from '../state/encUrlPreview';
import { forgetNotificationDeliveries } from '../notifications/delivery';
import { forgetHistoryShares } from '../state/historyShare';
import { forgetNameHues } from './nameHueStore';
import { takeAccountStorage } from '../state/accountStorage';
import { dropAccountQueries } from '../state/accountQueries';
import { forgetMovedTexts } from '../state/room/movedTexts';
import { forgetSignInMark } from '../features/recovery/signInVerificationState';
import { keepEndedSignIns, retireSignIn } from '../state/signIns';
import { broadcastAvatarCacheClear } from './media/avatarSession';

export type { SessionLeft } from './sessionLeft';
export { onSessionLeft } from './sessionLeft';

/**
 * Signs an account out of this device and deletes what it stored here, for
 * the user's press: nothing else calls it. The
 * messages the page wrote down to send, with their files, go first, and a
 * failure to delete them stops the sign-out, to try again; then the backend
 * ends the session and deletes its own stores, and the page what else it
 * kept. `signIn`, the sign-in the caller shows, is the one
 * signed out: one that ended meanwhile is not mistaken for a later one. A
 * removal that fails leaves the account listed, to try again.
 */
export const removeAccount = async (
  backend: AppBackend,
  account: string,
  options: { signIn?: string; ended?: boolean } = {}
): Promise<void> => {
  const summary = backend.accounts.all().find((a) => a.account === account);
  if (!summary) return;
  const { slot, userId } = summary;
  const signIn = options.signIn ?? summary.signIn;
  if (options.signIn !== undefined && summary.signIn !== options.signIn) {
    throw new Error('This sign-in has already ended.');
  }
  // What the journal holds for that sign-in goes first, and a failure
  // stops the sign-out; never what a later sign-in of the same user wrote
  // (this view may not know of it yet, and the backend refuses a removal
  // asked for an older one). The sign-in is not retired yet: a sign-out
  // that fails leaves it working.
  await (signIn !== undefined
    ? purgeSignIn(account, signIn, { retire: false })
    : purgeJournal(account));
  // No tab keeps texts for it from here on, whether or not it has heard of
  // the removal yet.
  markAccountRemoving(account);
  // What it stored per account on this device (where it was, folders,
  // categories, hidden media, room notification settings, call choices)
  // goes now, while no later sign-in of the same user can have written its
  // own; it comes back if the removal fails.
  const putBack = takeAccountStorage(account);
  // That very slot, whatever account key it is listed under by now, and
  // only for the sign-in the caller shows: the user pressed for it, on the
  // screen of a session the homeserver ended or anywhere else.
  const removed = await backend.client
    .request('accounts.remove', {
      account: `pending:${slot}`,
      reason: options.ended ? 'sessionEnded' : 'user',
      signIn,
    })
    .catch((error: unknown) => {
      unmarkAccountRemoving(account);
      putBack();
      throw error;
    });
  // Its last address, not one a later sign-in of the same user left.
  deleteLastActivePath(account, signIn);
  // From here nothing of the sign-in is kept in this view, and the journal
  // records in its own transaction that it ended, for every view; what a
  // view wrote meanwhile goes with it. Every view does the same once the
  // list drops the sign-in, and a start sweeps what is left.
  retireSignIn(signIn);
  await purgeSignIn(account, signIn).catch(() => undefined);
  // Decrypted text the Recent Mentions menu kept for it.
  forgetMentionScans(account, signIn);
  // What its searches found must not show to the next account.
  dropSearchCache(queryClient, account);
  // The texts of deleted messages it kept, which are its own.
  forgetAccountMessages(account);
  // Its answer about link previews in encrypted rooms.
  forgetEncUrlPreview(account);
  // Which events it was told about.
  forgetNotificationDeliveries(account);
  // What came of its invites' history keys.
  forgetHistoryShares(account);
  // The hues it read from profile pictures.
  if (signIn !== undefined) forgetNameHues(signIn);
  // Texts an earlier version moved into its composers.
  forgetMovedTexts(account);
  // Whether its sign-in is still to be asked to verify the device; a later
  // sign-in's mark is its own.
  forgetSignInMark(account, summary.deviceId);
  // What its queries fetched.
  dropAccountQueries(queryClient, account);
  if (!removed.sessionEnded || options.ended) {
    announceSessionLeft({
      account,
      userId: userId ?? undefined,
      neverReached: removed.neverReached,
      ended: options.ended,
    });
  }
  // The media the page saved is not kept per sign-in: all of it goes, and
  // what other accounts show is fetched again.
  clearMediaCache();
  await clearAvatarMediaStore().catch(() => undefined);
  broadcastAvatarCacheClear();
  await clearPackMediaStore().catch(() => undefined);

  const others = loggedInAccounts(backend.accounts.all()).filter((a) => a.slot !== slot);
  if (others.length > 0) return;
  // The UI's settings are not kept per account yet, so they are only safe
  // to drop when nobody is left to use them.
  window.localStorage.clear();
  // Which sign-ins ended stays known to every tab, so none writes back what
  // it kept of one.
  keepEndedSignIns();
  clearMessageCache();
};
