import React, { useCallback, useEffect, useLayoutEffect, useReducer } from 'react';
import { useStore } from 'jotai';
import { useAccount, useSignIn } from '../../../backend/hooks';
import { useRooms } from '../../hooks/useRooms';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';
import {
  isShareTargetAvailable,
  listenShareAvailable,
  popShareQueue,
  readSharedFiles,
  RefusedItem,
  SharePayload,
} from '../../utils/shareTarget';
import { PendingShare, stageShareToRoom } from './stageShare';
import { SharePicker } from './SharePicker';
import { ShareRefused } from './ShareRefused';

/**
 * Android share-target handler. Drains the native share queue (cold-start +
 * warm intents), has the shared files copied, names every file that was not
 * taken, with the reason, and shows the room picker so the user can drop the
 * content into a chat's composer. No-op outside the Android shell.
 */
// A drained share belongs to the mounted account. The buffer shares pending
// data between the native listener, file reads and the picker.
// Delivery policy: NEWEST WINS. A share is a "right now" gesture — when a new
// one arrives, anything still unhandled (a picker abandoned via Home, a
// backlog drained from a session where the UI never consumed it) is stale, and
// FIFO delivery would stage the *old* content under the user's fresh gesture.
// So an incoming share replaces every pending one, a multi-payload drain batch
// keeps only its newest entry, and payloads past the staleness cutoff are
// dropped outright. The native side already works this way (a warm intent
// supersedes the launch intent); this makes the JS side consistent with it.
const pendingShares: PendingShare[] = [];
let shareAccount: string | undefined;
let shareMount = 0;
const shareListeners = new Set<() => void>();
const notifyShareListeners = () => shareListeners.forEach((l) => l());
const replacePending = (items: PendingShare[]) => {
  if (items.length === 0) return;
  pendingShares.splice(0, pendingShares.length, ...items);
  notifyShareListeners();
};
/**
 * Remove one specific share (identity match). Completing/closing the picker
 * must not blind-shift a queue whose head may have been replaced by a newer
 * share meanwhile.
 */
const removePending = (item: PendingShare) => {
  const idx = pendingShares.indexOf(item);
  if (idx < 0) return;
  pendingShares.splice(idx, 1);
  notifyShareListeners();
};

// A share nobody acted on for this long is abandoned, not pending. Payloads
// without a native timestamp are treated as fresh.
const SHARE_MAX_AGE_MS = 30 * 60 * 1000;
const isFreshShare = (receivedAt?: number | null): boolean =>
  typeof receivedAt !== 'number' || Date.now() - receivedAt <= SHARE_MAX_AGE_MS;
const sweepStalePending = () => {
  const fresh = pendingShares.filter((p) => isFreshShare(p.receivedAt));
  if (fresh.length === pendingShares.length) return;
  pendingShares.splice(0, pendingShares.length, ...fresh);
  notifyShareListeners();
};

// The files of the newest share that were not taken (refused at once, too
// large, too slow to come, no space for them, not given), each with the
// reason. The user is told before the room picker opens, or instead of it
// when nothing else is left, rather than finding them missing later.
let refusedNotice: RefusedItem[] = [];
const dismissRefused = () => {
  refusedNotice = [];
  notifyShareListeners();
};

let draining = false;
let drainAgain = false;
// Bumped per non-empty drain. A batch may only land while it is still the
// newest: a slow content:// read must not resurrect its share over one that
// was drained later.
let drainGeneration = 0;

/**
 * Turn a drained batch into the pending share (having its files copied) and
 * surface it. Runs outside the drain latch: a slow or hung ContentProvider
 * read must not block later drains — a wedged latch used to silently kill
 * every subsequent warm share until the app was restarted.
 */
const stagePayloads = async (payloads: SharePayload[], generation: number) => {
  // Newest wins within the batch: more than one payload per drain means a
  // backlog piled up un-consumed — only the last still reflects user intent.
  const payload = payloads[payloads.length - 1];
  if (payloads.length > 1) {
    // eslint-disable-next-line no-console
    console.log('[sharetarget] dropping', payloads.length - 1, 'stale backlog payload(s)');
  }
  if (!isFreshShare(payload.receivedAt)) {
    // eslint-disable-next-line no-console
    console.log('[sharetarget] dropping share older than the staleness cutoff');
    return;
  }
  const { files, refused } = await readSharedFiles(payload);
  const text = payload.text ?? undefined;
  if (generation !== drainGeneration) {
    // eslint-disable-next-line no-console
    console.log('[sharetarget] discarding late-landing batch: a newer share arrived');
    return;
  }
  refusedNotice = refused;
  if (refused.length > 0) {
    // eslint-disable-next-line no-console
    console.log('[sharetarget] refused share:', refused.length, 'file(s)');
  }
  if (files.length === 0 && !text) {
    // Nothing to pick a room for: the notice alone, if anything was refused.
    pendingShares.splice(0, pendingShares.length);
    notifyShareListeners();
    return;
  }
  replacePending([{ files, text, receivedAt: payload.receivedAt ?? undefined }]);
  // eslint-disable-next-line no-console
  console.log('[sharetarget] staged share:', files.length, 'file(s)', text ? '+ text' : '');
};

/**
 * Drain the native share queue. Re-entrant: a call landing while a drain is in
 * flight schedules a follow-up drain instead of being dropped (a dropped nudge
 * left its share invisible in the native queue). Only the queue pop itself is
 * serialized; file reads happen per-batch outside the latch.
 */
const drainShares = async (account: string) => {
  if (account !== shareAccount) return;
  const mount = shareMount;
  sweepStalePending();
  if (draining) {
    drainAgain = true;
    return;
  }
  draining = true;
  let payloads: SharePayload[] = [];
  try {
    payloads = await popShareQueue();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[sharetarget] drain failed', err);
  } finally {
    draining = false;
    if (drainAgain) {
      drainAgain = false;
      if (shareAccount) drainShares(shareAccount);
    }
  }
  if (payloads.length > 0 && shareAccount === account && mount === shareMount) {
    drainGeneration += 1;
    await stagePayloads(payloads, drainGeneration);
  }
};

const LISTEN_MAX_ATTEMPTS = 5;

export function ShareTargetManager() {
  const account = useAccount();
  useLayoutEffect(() => {
    if (!isShareTargetAvailable()) return undefined;
    shareAccount = account;
    return () => {
      shareAccount = undefined;
      shareMount += 1;
      drainGeneration += 1;
      pendingShares.length = 0;
      refusedNotice = [];
    };
  }, [account]);
  const rooms = useRooms();
  const store = useStore();
  const signIn = useSignIn();
  const { navigateRoom } = useRoomNavigate();
  const [, forceRender] = useReducer((c: number) => c + 1, 0);

  useEffect(() => {
    if (!isShareTargetAvailable()) return undefined;

    let disposed = false;
    let unlisten = () => undefined as void;

    shareListeners.add(forceRender);
    // Cold start: read the launch intent now that we (and the client) are ready.
    drainShares(account);

    // Warm path: nudged whenever a new share arrives. Registration can fail
    // transiently (e.g. an IPC hiccup during boot); without a retry the session
    // would silently never receive warm shares again.
    const attachListener = (attempt: number) => {
      listenShareAvailable(() => drainShares(account)).then(
        (fn) => {
          if (disposed) fn();
          else unlisten = fn;
        },
        (err) => {
          // eslint-disable-next-line no-console
          console.warn('[sharetarget] listen failed (attempt', attempt, ')', err);
          if (!disposed && attempt < LISTEN_MAX_ATTEMPTS) {
            window.setTimeout(() => {
              if (!disposed) attachListener(attempt + 1);
            }, 2 ** attempt * 1000);
          }
        }
      );
    };
    attachListener(0);

    // Fallback: a share always foregrounds the app, so drain whenever we become
    // visible again. The native queue is the source of truth, which makes this
    // self-healing even when the warm `share-available` nudge got lost anywhere
    // along the Kotlin → JNI → webview chain.
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') drainShares(account);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      disposed = true;
      shareListeners.delete(forceRender);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      unlisten();
    };
  }, [account]);

  const current = shareAccount === account ? pendingShares[0] : undefined;
  const dropCurrent = useCallback(() => {
    if (current) removePending(current);
  }, [current]);

  const handleSelectRoom = useCallback(
    (roomId: string, isSpace: boolean) => {
      if (isSpace) return; // can't post into a space — keep the picker open
      if (!rooms.get(roomId) || !current) {
        dropCurrent();
        return;
      }
      const mount = shareMount;
      stageShareToRoom(store, account, roomId, current, signIn);
      navigateAfterModalHistory(() => {
        if (shareAccount !== account || shareMount !== mount) return;
        navigateRoom(roomId);
        dropCurrent();
      });
    },
    [account, rooms, store, current, signIn, navigateRoom, dropCurrent]
  );

  if (shareAccount === account && refusedNotice.length > 0) {
    return <ShareRefused items={refusedNotice} onClose={dismissRefused} />;
  }
  if (!current) return null;

  return <SharePicker share={current} requestClose={dropCurrent} onSelectRoom={handleSelectRoom} />;
}
