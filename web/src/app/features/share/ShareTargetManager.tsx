import { has } from '../../host/ways';
import React, { useCallback, useEffect, useLayoutEffect, useReducer, useState } from 'react';
import { useStore } from 'jotai';
import { useAccount, useSignIn } from '../../../backend/hooks';
import { useRooms } from '../../hooks/useRooms';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';
import { useSwitchAccount } from '../../hooks/useSwitchAccount';
import {
  listenShareAvailable,
  popShareQueue,
  readSharedFiles,
  RefusedItem,
  SharePayload,
} from '../../utils/shareTarget';
import { PendingShare, stageShareToRoom } from './stageShare';
import { SharePicker, ShareTarget } from './SharePicker';
import { ShareRefused } from './ShareRefused';
import { nameInWords } from '../../utils/nameInWords';

/**
 * Android share-target handler. Drains the native share queue (cold-start +
 * warm intents), has the shared files copied, names every file that was not
 * taken, with the reason, and shows the room picker so the user can drop the
 * content into a chat's composer, in any account signed in. No-op outside
 * the Android shell (development builds take shares from the browser suites).
 */
// A drained share belongs to the device, not to the account on the screen:
// it stays pending when another account is opened, and the picker shows it
// again there. The buffer shares pending data between the native listener,
// file reads and the picker.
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

/**
 * A share picked for a room of another account, while that account is being
 * opened. The picker stays up (saying so) until the account is on the
 * screen, then the share is staged in that room's composer; a newer share
 * waits behind it. Kept outside the component: the client of the account
 * the pick was made in goes when the other one opens.
 */
type Placing = {
  share: PendingShare;
  name: string;
  /**
   * Set once the picker's history entry is gone: only then may the picker
   * show it (and stop holding an entry of its own, which it would otherwise
   * give back a second time).
   */
  started: boolean;
};
let placing: Placing | undefined;
/** Why the last pick could not be placed, for the share it was made for. */
let placeError: { share: PendingShare; message: string } | undefined;

// Each share's picker is its own: a newer share gets a fresh one.
const shareKeys = new WeakMap<PendingShare, number>();
let lastShareKey = 0;
const keyOf = (share: PendingShare): number => {
  let key = shareKeys.get(share);
  if (key === undefined) {
    lastShareKey += 1;
    key = lastShareKey;
    shareKeys.set(share, key);
  }
  return key;
};

/** How long the picker's history entry may take to go before a pick gives up. */
const START_WAIT_MS = 3000;

/** Shares the browser suites hand a development build. */
const shareTargetActive = (): boolean => has('shareTarget') || import.meta.env.DEV;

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
  // Popped is gone from the native queue: it is staged whichever account is
  // on the screen by then.
  if (payloads.length > 0) {
    drainGeneration += 1;
    await stagePayloads(payloads, drainGeneration);
  }
};

const installTestShare = () => {
  if (!import.meta.env.DEV) return;
  const target = window as unknown as {
    diracTestShare?: (files: File[], text?: string, receivedAt?: number) => void;
  };
  target.diracTestShare = (files, text, receivedAt) => {
    drainGeneration += 1;
    replacePending([{ files, text, receivedAt: receivedAt ?? Date.now() }]);
  };
};

const LISTEN_MAX_ATTEMPTS = 5;

export function ShareTargetManager() {
  const account = useAccount();
  const [, forceRender] = useReducer((c: number) => c + 1, 0);
  useLayoutEffect(() => {
    if (!shareTargetActive()) return undefined;
    shareAccount = account;
    // A share still pending from the account shown before is shown again
    // in this one, before the first paint.
    if (pendingShares.length > 0 || placing) forceRender();
    return () => {
      shareAccount = undefined;
      shareMount += 1;
    };
  }, [account]);
  const rooms = useRooms();
  const store = useStore();
  const signIn = useSignIn();
  const { navigateRoom } = useRoomNavigate();
  const switchTo = useSwitchAccount();

  useEffect(() => {
    if (!shareTargetActive()) return undefined;
    installTestShare();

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
  // The account chosen on the picker, for the share it was chosen for.
  const [choice, setChoice] = useState<{ share: PendingShare; account: string }>();
  const shown = placing?.share ?? current;
  const chosen = choice && choice.share === shown ? choice.account : undefined;
  /**
   * Dismisses one share: the one a picker shows, never whichever is newest.
   * Giving back the picker's history entry before a pick closes it too, and a
   * share that arrived meanwhile must stay for the next picker.
   */
  const dropShare = useCallback((share: PendingShare) => {
    // A pick on its way to another account is not dismissed: the picker
    // closes once it is placed, or shows why it could not be.
    if (placing?.share === share) return;
    if (placeError?.share === share) placeError = undefined;
    removePending(share);
  }, []);
  const dropShown = useCallback(() => {
    if (shown) dropShare(shown);
  }, [shown, dropShare]);

  /** Opens `target`'s room and stages the share there, once it is open. */
  const placeInAccount = useCallback(
    (share: PendingShare, target: ShareTarget, roomId: string) => {
      const mine: Placing = { share, name: target.name, started: false };
      placing = mine;
      placeError = undefined;
      const fail = (message?: string) => {
        if (placing === mine) placing = undefined;
        if (message) placeError = { share, message };
        notifyShareListeners();
      };
      // A navigation of another surface still on its way can keep this one
      // from starting: the pick is then given back, not left hanging.
      const timer = window.setTimeout(() => {
        if (!mine.started) fail();
      }, START_WAIT_MS);
      // The picker's own history entry goes first, so that the switch adds
      // the room's entry where the picker opened. Its close on the way is
      // ignored while `placing` names its share.
      navigateAfterModalHistory(() => {
        window.clearTimeout(timer);
        if (placing !== mine) return;
        mine.started = true;
        notifyShareListeners();
        switchTo(target.account, { kind: 'room', roomId }).then(
          (outcome) => {
            if (outcome.status === 'opened' && outcome.account === target.account) {
              stageShareToRoom(store, target.account, roomId, share, target.signIn);
              if (placing === mine) placing = undefined;
              removePending(share);
              notifyShareListeners();
              return;
            }
            if (outcome.status === 'failed') fail(outcome.message);
            else if (outcome.status === 'attention')
              fail(`${nameInWords(target.name)} needs attention first.`);
            else fail();
          },
          (error: unknown) =>
            fail(
              `${nameInWords(target.name)} could not be opened: ${
                error instanceof Error ? error.message : error
              }`
            )
        );
      });
    },
    [store, switchTo]
  );

  const handleSelectRoom = useCallback(
    (roomId: string, isSpace: boolean, target: ShareTarget) => {
      if (isSpace) return; // can't post into a space — keep the picker open
      if (!current || placing) return;
      if (target.account !== account) {
        placeInAccount(current, target, roomId);
        return;
      }
      if (!rooms.get(roomId)) {
        dropShare(current);
        return;
      }
      if (placeError?.share === current) placeError = undefined;
      const mount = shareMount;
      const picked = current;
      stageShareToRoom(store, account, roomId, picked, signIn);
      navigateAfterModalHistory(() => {
        if (shareAccount !== account || shareMount !== mount) return;
        navigateRoom(roomId);
        dropShare(picked);
      });
    },
    [account, rooms, store, current, signIn, navigateRoom, dropShare, placeInAccount]
  );

  const handleChoose = useCallback(
    (chosenAccount: string) => {
      if (shown) setChoice({ share: shown, account: chosenAccount });
    },
    [shown]
  );

  if (shareAccount === account && refusedNotice.length > 0 && !placing) {
    return <ShareRefused items={refusedNotice} onClose={dismissRefused} />;
  }
  if (!shown || shareAccount !== account) return null;

  return (
    <SharePicker
      key={keyOf(shown)}
      share={shown}
      requestClose={dropShown}
      onSelectRoom={handleSelectRoom}
      chosen={chosen}
      onChoose={handleChoose}
      placing={placing?.share === shown && placing.started ? placing.name : undefined}
      error={placeError?.share === shown ? placeError.message : undefined}
    />
  );
}
