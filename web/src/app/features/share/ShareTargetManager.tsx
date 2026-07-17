import React, { useCallback, useEffect, useReducer } from 'react';
import { useStore } from 'jotai';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import {
  isShareTargetAvailable,
  listenShareAvailable,
  popShareQueue,
  readSharedFiles,
  SharePayload,
} from '../../utils/shareTarget';
import { PendingShare, stageShareToRoom } from './stageShare';
import { SharePicker } from './SharePicker';

/**
 * Android share-target handler. Drains the native share queue (cold-start +
 * warm intents), reads the shared bytes, and shows the room picker so the user
 * can drop the content into a chat's composer. No-op outside the Android shell.
 */
// Module-level pending queue, deliberately outside React state: the cold-start
// share is drained once (the native queue + launch intent are cleared on read),
// so if this component were to remount during client boot, component state would
// lose it. A module buffer survives remounts; a remounted instance re-renders
// from it.
const pendingShares: PendingShare[] = [];
const shareListeners = new Set<() => void>();
const notifyShareListeners = () => shareListeners.forEach((l) => l());
const enqueuePending = (items: PendingShare[]) => {
  if (items.length === 0) return;
  pendingShares.push(...items);
  notifyShareListeners();
};
const shiftPending = () => {
  pendingShares.shift();
  notifyShareListeners();
};

let draining = false;
let drainAgain = false;

/**
 * Turn drained payloads into pending shares (reading the shared bytes) and
 * surface them. Runs outside the drain latch: a slow or hung ContentProvider
 * read must not block later drains — a wedged latch used to silently kill
 * every subsequent warm share until the app was restarted.
 */
const stagePayloads = async (payloads: SharePayload[]) => {
  const pendings: PendingShare[] = [];
  for (let i = 0; i < payloads.length; i += 1) {
    const payload = payloads[i];
    // eslint-disable-next-line no-await-in-loop
    const files = await readSharedFiles(payload);
    const text = payload.text ?? undefined;
    if (files.length > 0 || text) pendings.push({ files, text });
  }
  // eslint-disable-next-line no-console
  console.log('[sharetarget] staged', payloads.length, 'payload(s) ->', pendings.length, 'pending');
  enqueuePending(pendings);
};

/**
 * Drain the native share queue. Re-entrant: a call landing while a drain is in
 * flight schedules a follow-up drain instead of being dropped (a dropped nudge
 * left its share invisible in the native queue). Only the queue pop itself is
 * serialized; file reads happen per-batch outside the latch.
 */
const drainShares = async () => {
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
      drainShares();
    }
  }
  if (payloads.length > 0) await stagePayloads(payloads);
};

const LISTEN_MAX_ATTEMPTS = 5;

export function ShareTargetManager() {
  const mx = useMatrixClient();
  const store = useStore();
  const { navigateRoom } = useRoomNavigate();
  const [, forceRender] = useReducer((c: number) => c + 1, 0);

  useEffect(() => {
    if (!isShareTargetAvailable()) return undefined;

    let disposed = false;
    let unlisten = () => undefined as void;

    shareListeners.add(forceRender);
    // Cold start: read the launch intent now that we (and the client) are ready.
    drainShares();

    // Warm path: nudged whenever a new share arrives. Registration can fail
    // transiently (e.g. an IPC hiccup during boot); without a retry the session
    // would silently never receive warm shares again.
    const attachListener = (attempt: number) => {
      listenShareAvailable(() => drainShares()).then(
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
      if (document.visibilityState === 'visible') drainShares();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      disposed = true;
      shareListeners.delete(forceRender);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      unlisten();
    };
  }, []);

  const current = pendingShares[0];
  const dropCurrent = useCallback(() => shiftPending(), []);

  const handleSelectRoom = useCallback(
    async (roomId: string, isSpace: boolean) => {
      if (isSpace) return; // can't post into a space — keep the picker open
      const room = mx.getRoom(roomId);
      if (!room || !current) {
        dropCurrent();
        return;
      }
      await stageShareToRoom(store, room, current);
      navigateRoom(roomId);
      dropCurrent();
    },
    [mx, store, current, navigateRoom, dropCurrent]
  );

  if (!current) return null;

  return <SharePicker share={current} requestClose={dropCurrent} onSelectRoom={handleSelectRoom} />;
}
