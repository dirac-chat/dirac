/* eslint-disable no-await-in-loop, no-restricted-syntax */
import { useEffect } from 'react';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { useAccount, useBackend } from '../../../backend/hooks';
import { useRooms } from '../../hooks/useRooms';
import { createBackfillManager, destroyBackfillManager, HistoryPage } from './BackfillManager';
import { getMessageIndexClient } from './MessageIndexClient';
import {
  extractIndexableEvent,
  getEditContent,
  getEditedEventId,
  getRedactedEventId,
} from './eventExtractor';
import type { SourceEvent } from './eventExtractor';
import type { IndexableEvent } from './types';

const RECONCILE_RETRY_BACKOFF_MS = [2_000, 5_000, 10_000, 30_000, 60_000];
// How much of a room's newest history a reconcile looks at.
const RECONCILE_PAGE = 50;

type ReconcileStatus = 'done' | 'pending';

let requestRoomReconcileHandler: ((roomId: string) => void) | null = null;
let enableRoomBackfetchHandler: ((roomId: string) => Promise<void>) | null = null;

function isCoverageEvent(event: IndexableEvent): boolean {
  return event.contentKind !== 'reaction';
}

function logSyncHeadRegressionAttempt(
  reason: string,
  roomId: string,
  syncHeadEventId: string,
  syncHeadTs: number | null,
  candidateEventId: string,
  candidateTs: number
): void {
  console.warn('[MessageIndex] Prevented sync_head regression', {
    reason,
    roomId,
    syncHeadEventId,
    syncHeadTs,
    candidateEventId,
    candidateTs,
  });
}

/** Asks the indexer to compare a room's index with the room, soon. */
export function requestRoomIndexReconcile(roomId: string): void {
  requestRoomReconcileHandler?.(roomId);
}

/**
 * Starts indexing a room's history. The index needs a message of the room
 * to count from: the newest one this device can read.
 */
export async function enableRoomBackfetch(roomId: string): Promise<void> {
  if (!enableRoomBackfetchHandler) {
    throw new Error('Cannot enable continuous backfetching: the search index is not running.');
  }
  await enableRoomBackfetchHandler(roomId);
}

/**
 * Keeps the search index of encrypted rooms up to date. The homeserver
 * cannot search what it cannot read, so the messages of encrypted rooms are
 * indexed on this device, as the backend hands them over decrypted.
 *
 * Every encrypted room's new messages are indexed as they arrive. A room
 * whose history is to be searchable too ("backfetch") also has a record of
 * how far the index reaches: its newest indexed message, the sync head. When
 * messages arrive that do not follow on from the sync head, what lies in
 * between is fetched in the background.
 */
export function EncryptedRoomIndexer() {
  const backend = useBackend();
  const userId = useAccount();
  const rooms = useRooms();
  const [encryptedSearchIndex] = useSetting(settingsAtom, 'encryptedSearchIndex');

  useEffect(() => {
    if (!encryptedSearchIndex) return undefined;

    const client = getMessageIndexClient();
    const history = async (
      roomId: string,
      from: string | undefined,
      limit: number
    ): Promise<HistoryPage> => {
      const page = await backend.request('room.history', { roomId, from, limit }, userId);
      return { events: page.events as SourceEvent[], end: page.end };
    };
    const isEncryptedRoom = (roomId: string) => rooms.get(roomId)?.encrypted === true;
    const backfillManager = createBackfillManager({
      userId,
      hasRoom: (roomId) => rooms.get(roomId) !== undefined,
      history,
    });

    const roomQueue = new Map<string, Promise<void>>();
    const pendingReconciles = new Map<string, { attempt: number; dueAt: number }>();
    let disposed = false;
    let reconcileWakeTimer: number | null = null;
    const initPromise = client.init(userId);

    const enqueueRoomWork = (roomId: string, work: () => Promise<void>) => {
      const running = roomQueue.get(roomId) ?? Promise.resolve();
      const next = running
        .catch(() => {
          // keep queue alive after failures
        })
        .then(work)
        .catch((err) => {
          console.error('[MessageIndex] Room queue failed:', err);
        });
      roomQueue.set(roomId, next);
      next.finally(() => {
        if (roomQueue.get(roomId) === next) {
          roomQueue.delete(roomId);
        }
      });
    };

    let enqueueRoomReconcile: (roomId: string, attempt?: number) => void = () => {
      throw new Error('enqueueRoomReconcile used before initialization');
    };

    function clearReconcileWakeTimer() {
      if (reconcileWakeTimer !== null) {
        window.clearTimeout(reconcileWakeTimer);
        reconcileWakeTimer = null;
      }
    }

    function scheduleReconcileWake() {
      clearReconcileWakeTimer();
      if (pendingReconciles.size === 0) return;

      let earliestDueAt: number | null = null;
      pendingReconciles.forEach((state) => {
        if (earliestDueAt === null || state.dueAt < earliestDueAt) {
          earliestDueAt = state.dueAt;
        }
      });
      if (earliestDueAt === null) return;

      const delay = Math.max(0, earliestDueAt - Date.now());
      reconcileWakeTimer = window.setTimeout(() => {
        reconcileWakeTimer = null;
        if (disposed) return;

        const now = Date.now();
        pendingReconciles.forEach((state, roomId) => {
          if (state.dueAt <= now) {
            pendingReconciles.delete(roomId);
            enqueueRoomReconcile(roomId, state.attempt);
          }
        });

        scheduleReconcileWake();
      }, delay);
    }

    function markReconcilePending(roomId: string, attempt: number) {
      if (attempt >= RECONCILE_RETRY_BACKOFF_MS.length) {
        pendingReconciles.delete(roomId);
        return;
      }

      pendingReconciles.set(roomId, {
        attempt: attempt + 1,
        dueAt: Date.now() + RECONCILE_RETRY_BACKOFF_MS[attempt],
      });
      scheduleReconcileWake();
    }

    /**
     * Puts events into the index, oldest first: an edit changes the message
     * it edits, a redaction removes its target, everything else is indexed.
     * Returns what was indexed.
     */
    const ingest = async (roomId: string, events: SourceEvent[]): Promise<IndexableEvent[]> => {
      const indexables: IndexableEvent[] = [];
      for (const event of events) {
        const redactedEventId = getRedactedEventId(event);
        const editedEventId = getEditedEventId(event);
        if (redactedEventId) {
          await client.deleteEvent(roomId, redactedEventId);
        } else if (editedEventId) {
          const editContent = getEditContent(event);
          if (editContent) await client.updateEventContent(editedEventId, editContent);
        } else {
          const indexable = extractIndexableEvent(event, roomId, userId);
          if (indexable) indexables.push(indexable);
        }
      }
      if (indexables.length > 0) await client.indexEvents(indexables);
      return indexables;
    };

    const storedTimestamp = async (roomId: string, eventId: string): Promise<number | null> =>
      (await client.getStoredMessage(roomId, eventId))?.origin_server_ts ?? null;

    /**
     * Compares the index of a room with the room's newest history and moves
     * the sync head there, scheduling a fetch of whatever lies between the
     * old head and that history.
     */
    const reconcileRoom = async (roomId: string): Promise<ReconcileStatus> => {
      await initPromise.catch(() => undefined);
      if (!client.isPersistentStorageAvailable()) return 'done';
      if (!isEncryptedRoom(roomId)) return 'done';

      const status = await client.getRoomStatus(roomId);
      if (!status?.backfetchEnabled) return 'done';

      let page: HistoryPage;
      try {
        page = await history(roomId, undefined, RECONCILE_PAGE);
      } catch {
        return 'pending';
      }
      // Oldest first, as the events happened.
      const events = page.events.slice().reverse();
      const coverageEvents = (await ingest(roomId, events)).filter(isCoverageEvent);
      if (coverageEvents.length === 0) return 'done';

      const oldest = coverageEvents[0];
      const newest = coverageEvents[coverageEvents.length - 1];
      const syncHead = status.syncHeadEventId;

      if (!syncHead) {
        await client.setBackfetchEnabled(roomId, true, newest.eventId);
        backfillManager.wake();
        return 'done';
      }
      if (syncHead === newest.eventId) return 'done';

      // The head is on this page, or the room begins on it: nothing lies
      // between the head and the newest message.
      if (events.some((event) => event.event_id === syncHead) || !page.end) {
        await client.setSyncHead(roomId, newest.eventId);
        return 'done';
      }

      const syncHeadTs = await storedTimestamp(roomId, syncHead);
      if (syncHeadTs !== null && newest.originServerTs <= syncHeadTs) {
        logSyncHeadRegressionAttempt(
          'reconcile_timestamp',
          roomId,
          syncHead,
          syncHeadTs,
          newest.eventId,
          newest.originServerTs
        );
        return 'done';
      }

      await client.scheduleGapAndAdvanceSyncHead(roomId, oldest.eventId, newest.eventId, page.end);

      const nextStatus = await client.getRoomStatus(roomId);
      if (nextStatus?.syncHeadEventId !== newest.eventId) {
        return 'pending';
      }

      backfillManager.wake();
      return 'done';
    };

    enqueueRoomReconcile = (roomId: string, attempt = 0) => {
      pendingReconciles.delete(roomId);
      enqueueRoomWork(roomId, async () => {
        const status = await reconcileRoom(roomId);
        if (status === 'pending') {
          markReconcilePending(roomId, attempt);
        }
      });
    };

    /** What a sync brought for a room. */
    const processDelivery = async (
      roomId: string,
      events: SourceEvent[],
      limited: boolean,
      late: boolean
    ) => {
      await initPromise.catch(() => undefined);
      if (!client.isPersistentStorageAvailable()) return;

      try {
        // Edits and redactions change what is indexed; they are not messages
        // of their own.
        const coverageEvents = events.flatMap((event) => {
          if (getRedactedEventId(event) || getEditedEventId(event)) return [];
          const indexable = extractIndexableEvent(event, roomId, userId);
          return indexable && isCoverageEvent(indexable) ? [indexable] : [];
        });
        // Whether any of them is new to the index decides if the head moves.
        let hasNew = false;
        for (const event of coverageEvents) {
          if (!(await client.hasEvent(roomId, event.eventId))) {
            hasNew = true;
            break;
          }
        }
        await ingest(roomId, events);

        // Messages that became readable late sit where they were sent, not
        // at the end of the room: the head stays.
        if (late) return;

        const status = await client.getRoomStatus(roomId);
        if (!status?.backfetchEnabled) return;

        // The sync skipped part of the room: the room's history tells what
        // lies between the head and these.
        if (limited) {
          enqueueRoomReconcile(roomId, 0);
          return;
        }
        if (!hasNew) return;

        const newest = coverageEvents[coverageEvents.length - 1];
        if (!status.syncHeadEventId) {
          await client.setSyncHead(roomId, newest.eventId);
          return;
        }
        const syncHeadTs = await storedTimestamp(roomId, status.syncHeadEventId);
        if (syncHeadTs !== null && newest.originServerTs < syncHeadTs) {
          logSyncHeadRegressionAttempt(
            'live_event_timestamp',
            roomId,
            status.syncHeadEventId,
            syncHeadTs,
            newest.eventId,
            newest.originServerTs
          );
          return;
        }
        // These follow on from what was delivered before.
        await client.setSyncHead(roomId, newest.eventId);
      } catch (err) {
        console.error('[MessageIndex] Failed to index events:', err);
      }
    };

    const reconcileEnabledRooms = async () => {
      const statuses = await Promise.all(
        rooms
          .all()
          .filter((room) => room.encrypted)
          .map(async (room) => {
            const roomStatus = await client.getRoomStatus(room.roomId);
            return roomStatus?.backfetchEnabled ? room.roomId : null;
          })
      );
      statuses
        .filter((roomId): roomId is string => roomId !== null)
        .forEach((roomId) => enqueueRoomReconcile(roomId, 0));
    };

    // Each snapshot of the stream is a delivery, so the stream is read as it
    // comes instead of through the replica, which only keeps the latest.
    let delivered = false;
    const closeFeed = backend.subscribe('roomEvents', {}, userId, {
      snapshot: (delivery) => {
        if (disposed) return;
        if (!delivery) {
          // Nothing yet. Later on it means that deliveries were missed.
          if (delivered) {
            reconcileEnabledRooms().catch(() => undefined);
          }
          delivered = true;
          return;
        }
        delivered = true;
        const { roomId, limited, late } = delivery;
        const events = delivery.events as SourceEvent[];
        enqueueRoomWork(roomId, () => processDelivery(roomId, events, limited, late));
      },
      diff: () => undefined,
      end: () => undefined,
    });

    requestRoomReconcileHandler = (roomId) => {
      if (disposed) return;
      enqueueRoomReconcile(roomId, 0);
    };
    enableRoomBackfetchHandler = async (roomId) => {
      await initPromise;
      const status = await client.getRoomStatus(roomId);
      if (status?.syncHeadEventId) {
        await client.setBackfetchEnabled(roomId, true);
      } else {
        const page = await history(roomId, undefined, RECONCILE_PAGE);
        const coverageEvents = (await ingest(roomId, page.events.slice().reverse())).filter(
          isCoverageEvent
        );
        const newest = coverageEvents[coverageEvents.length - 1];
        if (!newest) {
          throw new Error(
            'Cannot enable continuous backfetching yet: the room has no recent message that this device can read.'
          );
        }
        await client.setBackfetchEnabled(roomId, true, newest.eventId);
      }
      backfillManager.start();
      backfillManager.wake();
      enqueueRoomReconcile(roomId, 0);
    };

    initPromise
      .then(async () => {
        if (disposed) return;
        if (!client.isPersistentStorageAvailable()) {
          return;
        }

        backfillManager.start();
        // What happened while the app was closed is found in the rooms'
        // history.
        await reconcileEnabledRooms();
      })
      .catch((err) => {
        console.error('[MessageIndex] Failed to initialize:', err);
      });

    return () => {
      disposed = true;
      closeFeed();
      destroyBackfillManager();
      clearReconcileWakeTimer();
      pendingReconciles.clear();
      requestRoomReconcileHandler = null;
      enableRoomBackfetchHandler = null;
    };
  }, [backend, userId, rooms, encryptedSearchIndex]);

  return null;
}
