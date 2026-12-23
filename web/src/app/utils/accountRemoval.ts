import type { AppState, Removed, RetiredSignIn } from '../../backend/protocol.gen';
import { BackendError } from '../../backend/client';
import { AppBackend } from '../state/backend';
import {
  clearMessageCache,
  forgetAccountMessages,
  markAccountRemoving,
  unmarkAccountRemoving,
} from '../plugins/message-cache';
import { clearAvatarMediaStore } from './avatar-media-store';
import { clearMediaCache } from './media-cache';
import { clearPackMediaStore } from './pack-media-store';
import { forgetPackMediaReads } from './pack-media-sweep';
import { clearSanitizedHtmlCache } from './sanitizedHtmlCache';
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
import { settings } from '../state/preferences';
import { forgetUnreadable } from '../state/preferences/oldStore';
import { takeAccountStorage } from '../state/accountStorage';
import { dropAccountQueries } from '../state/accountQueries';
import { forgetMovedTexts } from '../state/room/movedTexts';
import { forgetSignInMark } from '../features/recovery/signInVerificationState';
import { keepEndedSignIns, retireSignIn } from '../state/signIns';
import { broadcastAvatarCacheClear } from './media/avatarSession';
import { forgetColoredCode } from '../plugins/code-colors/colored';

export type { SessionLeft } from './sessionLeft';
export { onSessionLeft } from './sessionLeft';

/** A sign-in the backend removed, whose page data is to go too. */
type Retired = RetiredSignIn;

/**
 * Deletes what the page itself kept of a sign-in that the backend no longer
 * has. What it kept per account goes too when `accountGone` (no later
 * sign-in of the same user is listed); what it kept per sign-in always.
 */
const forgetPageData = (retired: Retired, accountGone: boolean) => {
  const { account, signIn } = retired;
  // Its last address, not one a later sign-in of the same user left.
  deleteLastActivePath(account, signIn);
  // Where the mentions of the user are, kept for the lists of them.
  forgetMentionScans(account, signIn);
  // The hues it read from profile pictures.
  if (signIn !== undefined) forgetNameHues(signIn);
  // Sanitized message HTML bodies cached across renders.
  clearSanitizedHtmlCache();
  // The code of its messages, kept with its colors.
  forgetColoredCode();
  if (!accountGone) return;
  // Whether its sign-in is still to be asked to verify the device; while a
  // later sign-in of the same user is listed, the mark is that one's.
  forgetSignInMark(account);
  // What its searches found must not show to the next account.
  dropSearchCache(queryClient, account);
  // The texts of deleted messages it kept, which are its own.
  forgetAccountMessages(account);
  // Its answer about link previews in encrypted rooms.
  forgetEncUrlPreview(account);
  // Settings that could not be read, which may hold its keywords.
  forgetUnreadable();
  // Which events it was told about.
  forgetNotificationDeliveries(account);
  // What came of its invites' history keys.
  forgetHistoryShares(account);
  // Texts an earlier version moved into its composers.
  forgetMovedTexts(account);
  // What its queries fetched.
  dropAccountQueries(queryClient, account);
};

/**
 * The media the page saved is not kept per sign-in: all of it goes. False
 * when some of it could not be deleted.
 */
const clearSharedMedia = async (): Promise<boolean> => {
  clearMediaCache();
  const avatars = await clearAvatarMediaStore().then(
    () => true,
    () => false
  );
  broadcastAvatarCacheClear();
  forgetPackMediaReads();
  const packs = await clearPackMediaStore().then(
    () => true,
    () => false
  );
  return avatars && packs;
};

/**
 * Whether a retired sign-in is listed now, under whichever account: then
 * nothing of it is touched. One from before sign-ins had IDs is listed
 * while its account is.
 */
const stillListed = (retired: Retired, state: AppState): boolean =>
  retired.signIn === undefined
    ? state.listedUsers.includes(retired.account)
    : state.listedSignIns.includes(retired.signIn);

type SweepBackend = Pick<AppBackend, 'client'>;

/**
 * Deletes what the page kept of every sign-in the backend removed
 * (`retired` in the app's state, recorded in the same change that removed
 * the sign-in, whichever process or tab did it), then tells the backend,
 * which forgets those. One that is still listed is left alone; one whose
 * deletion fails is kept, and tried again at the next look. When nobody is
 * signed in any more, the UI's settings go too: they are not kept per
 * account yet. One run at a time, across tabs.
 */
export const sweepRetired = (backend: SweepBackend): Promise<void> => {
  const run = async () => {
    // Asked inside the lock: the list as the backend has it now, never one
    // this tab got earlier, which may not have a sign-in another tab just
    // began.
    const state = await backend.client.request('app.state', {});
    const retired = state.retired ?? [];
    if (retired.length === 0) return;
    const done: Retired[] = [];
    await retired.reduce(
      (before, one) =>
        before.then(async () => {
          if (stillListed(one, state)) return;
          const accountGone = !state.listedUsers.includes(one.account);
          if (accountGone) takeAccountStorage(one.account);
          retireSignIn(one.signIn);
          forgetPageData(one, accountGone);
          try {
            await (one.signIn !== undefined
              ? purgeSignIn(one.account, one.signIn)
              : purgeJournal(one.account));
          } catch {
            // Kept, and tried again at the next look.
            return;
          }
          done.push(one);
        }),
      Promise.resolve()
    );
    if (done.length === 0) return;
    // What other accounts show is fetched again. Media that could not be
    // deleted keeps the sign-ins retired, for the next look to try again.
    if (!(await clearSharedMedia())) return;
    // Asked again: another tab may have begun a sign-in while this one
    // deleted, and its settings stay.
    const now = state.listedUsers.length === 0 && (await backend.client.request('app.state', {}));
    if (now && now.listedUsers.length === 0) {
      window.localStorage.clear();
      // The page forgets them too, and never writes them back.
      settings.emptied();
      // Which sign-ins ended stays known to every tab, so none writes back
      // what it kept of one.
      keepEndedSignIns();
      clearMessageCache();
    }
    await backend.client.request('app.dismissRetired', { done });
  };
  const locks = globalThis.navigator?.locks;
  const turn = locks ? (locks.request('dirac-page-sweep', run) as Promise<void>) : run();
  return turn.catch(() => undefined);
};

/**
 * Sweeps at the start, and again each time a sign-in leaves the list,
 * whichever tab or process removed it.
 */
export const watchRetired = (
  backend: SweepBackend & { accounts: Pick<AppBackend['accounts'], 'all' | 'subscribe'> }
): void => {
  const key = () =>
    backend.accounts
      .all()
      .map((summary) => `${summary.account}\n${summary.signIn ?? ''}`)
      .sort()
      .join('\n\n');
  // In every tab, not only the one that empties the storage.
  const tellSettings = () => settings.someoneIsIn(backend.accounts.all().length > 0);
  let listed = new Set(key().split('\n\n'));
  tellSettings();
  sweepRetired(backend);
  backend.accounts.subscribe(() => {
    tellSettings();
    const now = new Set(key().split('\n\n'));
    const left = [...listed].some((one) => !now.has(one));
    listed = now;
    if (left) sweepRetired(backend);
  });
};

/**
 * A removal the page stopped waiting for (`timeout`: the backend still ends
 * the session and deletes the stores, which can take longer than a command
 * may stay silent) goes on: waited for until the sign-in leaves the list,
 * or its sign-out shows that it stopped part way.
 */
const removalGoesOn = (
  backend: Pick<AppBackend, 'accounts'>,
  slot: string,
  signIn: string | undefined
): Promise<Removed> =>
  new Promise((resolve, reject) => {
    let stop: () => unknown = () => undefined;
    const look = () => {
      const summary = backend.accounts.all().find((one) => one.slot === slot);
      if (!summary || summary.signIn !== signIn) {
        stop();
        resolve({ sessionEnded: true, neverReached: false });
      } else if (summary.attention === 'teardownUnfinished' && !summary.cleaning?.running) {
        stop();
        reject(new Error('Removing it from this device stopped part way.'));
      }
    };
    stop = backend.accounts.subscribe(look);
    look();
  });

/**
 * The browser suites stop a removal here in a development build, to see a
 * page closed part way through it (`hold`) and one that fails (`fail`).
 */
const testRemovalStep = async (): Promise<void> => {
  if (!import.meta.env?.DEV) return;
  const step = (globalThis as { diracTestRemoval?: 'hold' | 'fail' }).diracTestRemoval;
  if (step === 'fail') throw new Error('the test stopped the removal');
  if (step === 'hold') {
    await new Promise<never>(() => {
      // Never settles: the page is closed meanwhile.
    });
  }
};

/**
 * Signs an account out of this device and deletes what it stored here, for
 * the user's press: nothing else calls it. The messages the page wrote down
 * to send, with their files, go first, and a failure to delete them stops
 * the sign-out, to try again; then the backend ends the session and deletes
 * its own stores, and the page what else it kept (`sweepRetired`, which a
 * start finishes if the page closes before it is done). `signIn`, the
 * sign-in the caller shows, is the one signed out: one that ended meanwhile
 * is not mistaken for a later one. A removal that fails leaves the account
 * listed, to try again. Never for an account whose deletion its homeserver
 * confirmed: the backend removes that one by itself.
 */
export const removeAccount = async (
  backend: AppBackend,
  account: string,
  options: { signIn?: string; ended?: boolean; deletionAcknowledged?: boolean } = {}
): Promise<void> => {
  const summary = backend.accounts.all().find((a) => a.account === account);
  if (!summary) return;
  const { slot, userId } = summary;
  const signIn = options.signIn ?? summary.signIn;
  if (options.signIn !== undefined && summary.signIn !== options.signIn) {
    throw new Error('This sign-in has already ended.');
  }
  await testRemovalStep();
  // Nothing of the page's data goes before the backend has removed the
  // sign-in: a removal it refuses, or a page closed while it is asked,
  // leaves the drafts and the messages waiting to be sent as they were.
  // No tab keeps texts for it from here on, whether or not it has heard of
  // the removal yet.
  markAccountRemoving(account);
  // That very slot, whatever account key it is listed under by now, and
  // only for the sign-in the caller shows: the user pressed for it, on the
  // screen of a session the homeserver ended or anywhere else. For a
  // session that ended, the backend checks that it did.
  const removed = await backend.client
    .request('accounts.remove', {
      account: `pending:${slot}`,
      reason: options.ended ? 'sessionEnded' : 'user',
      signIn,
      // The screen told the user that nobody knows whether its homeserver
      // deleted it: without that, the backend refuses such a removal.
      ...(options.deletionAcknowledged ? { deletionAcknowledged: true } : {}),
    })
    .catch((error: unknown) =>
      error instanceof BackendError && error.code === 'timeout'
        ? removalGoesOn(backend, slot, signIn)
        : Promise.reject(error)
    )
    .catch((error: unknown) => {
      unmarkAccountRemoving(account);
      throw error;
    });
  if (options.deletionAcknowledged) {
    // Its homeserver may have deleted it: nobody knows.
    announceSessionLeft({ account, userId: userId ?? undefined, deleted: 'unconfirmed' });
  } else if (!removed.sessionEnded || options.ended) {
    announceSessionLeft({
      account,
      userId: userId ?? undefined,
      neverReached: removed.neverReached,
      ended: options.ended,
    });
  }
  // The backend recorded the sign-in as retired as it removed it: what the
  // page kept of it goes now (`sweepRetired`), the messages waiting to be
  // sent and, unless the backend lists the same user again, its drafts and
  // settings; a start finishes what a page closed meanwhile left.
  await sweepRetired(backend);
};
