/* eslint-disable no-console */
import { useEffect } from 'react';
import { useStore } from 'jotai';
import { EventStatus, MatrixEvent, RoomEvent, RoomEventHandlerMap } from 'matrix-js-sdk';

import { useMatrixClient } from '../../hooks/useMatrixClient';
import { forgetTextSend, outboxAtom, restoreOutboxEntries } from '../../state/outbox';

/**
 * The journal half of the outbox (see docs/sending.md, Journal), kept out of
 * `OutboxManager` so the manager stays a pure in-memory pipeline driver:
 *
 * - on mount, restores this user's unconfirmed sends into the tray (after
 *   reconciling them against what the rooms already contain);
 * - for the rest of the session, deletes a record as soon as its event is
 *   confirmed by the server (or explicitly discarded by the user).
 */
/**
 * Only one tab may restore. Held (never released) for the lifetime of the
 * session that wins it, so a second tab opened later still skips the restore
 * rather than racing the first one's tray.
 */
const RESTORE_LOCK = 'dirac-outbox-restore';

export function OutboxPersistence() {
  const mx = useMatrixClient();
  const store = useStore();

  useEffect(() => {
    let disposed = false;
    // One send produces several confirmation signals (SENT, the id swap, the
    // remote echo); the first one settles it and the rest are ignored.
    const settled = new Set<string>();
    const isSettled = (txnId: string) => settled.has(txnId);

    const runRestore = (): Promise<void> =>
      // `isSettled` closes the window between the IndexedDB read starting and
      // its entries being added: an echo that lands in between has already
      // settled the record, and re-adding it would show a delivered message as
      // an unsent one.
      restoreOutboxEntries(mx, isSettled).then(
        (entries) => {
          if (disposed) return;
          entries.forEach((entry) => store.set(outboxAtom, { type: 'ADD', entry }));
        },
        (error) => {
          console.warn('[Outbox] Failed to restore persisted entries:', error);
        }
      );

    // Resolving this is what releases the Web Lock; it is deliberately only
    // called from the cleanup below, so the lock is held for as long as this
    // client session lives.
    let releaseLock: (() => void) | undefined;

    if (navigator.locks) {
      navigator.locks
        .request(RESTORE_LOCK, { mode: 'exclusive', ifAvailable: true }, (lock) => {
          // Another tab owns the restore. Skip it outright: restoring the same
          // records twice would put one entry in two trays, and both could
          // retry it. This tab's *own* sends still journal and settle normally
          // — only the recovery of a previous session is single-tab.
          if (!lock) return undefined;
          return runRestore().then(
            () =>
              new Promise<void>((resolve) => {
                if (disposed) {
                  resolve();
                  return;
                }
                releaseLock = resolve;
              })
          );
        })
        .catch((error) => {
          console.warn('[Outbox] Restore lock request failed:', error);
        });
    } else {
      // No Web Locks API (an old WebView, or a non-secure context). Degraded:
      // restore unguarded, exactly as before — two tabs opened at once can then
      // both restore, which is a far smaller problem than never restoring.
      runRestore();
    }

    const settle = (txnId: string) => {
      if (settled.has(txnId)) return;
      settled.add(txnId);
      forgetTextSend(mx, txnId);
      // A restored entry the user never touched, confirmed by an echo that only
      // reached us now: it is delivered, so it must leave the tray too.
      const entry = store
        .get(outboxAtom)
        .find((other) => other.kind === 'text' && other.txnId === txnId);
      if (entry) store.set(outboxAtom, { type: 'REMOVE', id: entry.id });
    };

    const handleLocalEchoUpdated: RoomEventHandlerMap[RoomEvent.LocalEchoUpdated] = (mEvent) => {
      const txnId = mEvent.getTxnId();
      if (!txnId) return;
      // `SENT` = the server took it; `null` = the id swap on the remote echo;
      // `CANCELLED` = the user pressed Delete on a failed echo (see
      // docs/sending.md, Failed text messages). Anything else
      // (SENDING/QUEUED/NOT_SENT) is exactly what the record is for.
      const { status } = mEvent;
      if (status === EventStatus.SENT || status === null || status === EventStatus.CANCELLED) {
        settle(txnId);
      }
    };

    // Belt and suspenders: a remote echo that arrives without the local
    // echo still around to be updated — e.g. it was sent from here, then the
    // timeline was reset — carries our transaction id in `unsigned`.
    const handleTimeline: RoomEventHandlerMap[RoomEvent.Timeline] = (
      mEvent: MatrixEvent,
      _room,
      _toStartOfTimeline,
      removed
    ) => {
      if (removed) return;
      // Remote events only. `mx.sendMessage` emits this synchronously for its
      // *own* local echo — from inside `room.addPendingEvent`, before the HTTP
      // request is even issued — and that echo already carries the txn id, so
      // treating it as confirmation would delete the record the same tick it
      // was written, leaving the send unjournaled for its entire flight. A
      // local echo is identified by a non-null `status` (SENDING/QUEUED/
      // NOT_SENT) and its synthetic `~`-prefixed id; the SENT and id-swap
      // transitions are `handleLocalEchoUpdated`'s job, not this listener's.
      if (mEvent.status !== null) return;
      if (mEvent.getId()?.startsWith('~')) return;
      const txnId = mEvent.getUnsigned().transaction_id ?? mEvent.getTxnId();
      if (txnId) settle(txnId);
    };

    mx.on(RoomEvent.LocalEchoUpdated, handleLocalEchoUpdated);
    mx.on(RoomEvent.Timeline, handleTimeline);

    return () => {
      disposed = true;
      // Hand the restore claim to whichever tab (or the next mount of this one)
      // asks next; holding it past the session would deadlock every future
      // restore.
      releaseLock?.();
      releaseLock = undefined;
      mx.removeListener(RoomEvent.LocalEchoUpdated, handleLocalEchoUpdated);
      mx.removeListener(RoomEvent.Timeline, handleTimeline);
    };
  }, [mx, store]);

  return null;
}
