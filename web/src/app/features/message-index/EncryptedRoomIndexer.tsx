import { useEffect } from 'react';
import {
  Direction,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { getBackfillManager } from './BackfillManager';
import { getMessageIndexClient } from './MessageIndexClient';
import { extractIndexableEvent, getEditContent, getEditedEventId } from './eventExtractor';
import type { IndexableEvent } from './types';

const RECONCILE_RETRY_BACKOFF_MS = [2_000, 5_000, 10_000, 30_000, 60_000];

type ReconcileStatus = 'done' | 'pending';

let requestRoomReconcileHandler: ((roomId: string) => void) | null = null;

function isCoverageEvent(event: IndexableEvent): boolean {
  return event.contentKind !== 'reaction';
}

function getKnownEventOrdering(room: Room, leftEventId: string, rightEventId: string): number | null {
  const liveEvents = room.getLiveTimeline().getEvents();
  const leftIndex = liveEvents.findIndex((evt) => evt.getId() === leftEventId);
  const rightIndex = liveEvents.findIndex((evt) => evt.getId() === rightEventId);
  if (leftIndex >= 0 && rightIndex >= 0) {
    if (leftIndex < rightIndex) return -1;
    if (leftIndex > rightIndex) return 1;
    return 0;
  }

  return room.compareEventOrdering(leftEventId, rightEventId);
}

function getKnownEventTimestamp(room: Room, eventId: string): number | null {
  const event = room.findEventById(eventId);
  if (!event) return null;
  const ts = event.getTs();
  return typeof ts === 'number' && Number.isFinite(ts) ? ts : null;
}

function getNewestLiveCoverageEvent(room: Room, myUserId: string): IndexableEvent | null {
  const liveEvents = room.getLiveTimeline().getEvents();
  for (let index = liveEvents.length - 1; index >= 0; index -= 1) {
    const event = liveEvents[index];
    const indexable = extractIndexableEvent(event, myUserId);
    if (indexable && isCoverageEvent(indexable)) {
      return indexable;
    }
  }
  return null;
}

function logSyncHeadRegressionAttempt(
  reason: string,
  roomId: string,
  syncHeadEventId: string,
  syncHeadTs: number | null,
  candidateEventId: string,
  candidateTs: number,
  ordering: number | null
): void {
  console.warn('[MessageIndex] Prevented sync_head regression', {
    reason,
    roomId,
    syncHeadEventId,
    syncHeadTs,
    candidateEventId,
    candidateTs,
    ordering,
  });
}

export function requestRoomIndexReconcile(roomId: string): void {
  requestRoomReconcileHandler?.(roomId);
}

export function EncryptedRoomIndexer() {
  const mx = useMatrixClient();
  const [encryptedSearchIndex] = useSetting(settingsAtom, 'encryptedSearchIndex');

  useEffect(() => {
    if (!encryptedSearchIndex) return undefined;

    const client = getMessageIndexClient();
    const backfillManager = getBackfillManager(mx);
    const userId = mx.getUserId();
    if (!userId) return undefined;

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
    let reconcileRoom: (roomId: string) => Promise<ReconcileStatus> = async () => {
      throw new Error('reconcileRoom used before initialization');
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

    enqueueRoomReconcile = (roomId: string, attempt = 0) => {
      pendingReconciles.delete(roomId);
      enqueueRoomWork(roomId, async () => {
        const status = await reconcileRoom(roomId);
        if (status === 'pending') {
          markReconcilePending(roomId, attempt);
        }
      });
    };

    const processEvent = async (mEvent: MatrixEvent, roomId: string, gapStartToken: string | null) => {
      await initPromise.catch(() => undefined);
      if (!client.isPersistentStorageAvailable()) return;

      const myUserId = mx.getUserId();
      if (!myUserId) return;

      const editedEventId = getEditedEventId(mEvent);
      if (editedEventId) {
        const editContent = getEditContent(mEvent);
        if (editContent) {
          client.updateEventContent(editedEventId, editContent).catch((err) => {
            console.error('[MessageIndex] Failed to update edited event:', err);
          });
        }
        return;
      }

      const indexable = extractIndexableEvent(mEvent, myUserId);
      if (!indexable) return;

      try {
        const alreadyIndexed = await client.hasEvent(roomId, indexable.eventId);
        await client.indexEvents([indexable]);
        if (alreadyIndexed) return;
        if (!isCoverageEvent(indexable)) return;

        const status = await client.getRoomStatus(roomId);
        if (!status?.backfetchEnabled) return;

        if (!status.syncHeadEventId) {
          const room = mx.getRoom(roomId);
          const newestLiveCoverage =
            room !== null ? getNewestLiveCoverageEvent(room, myUserId) : null;
          if (newestLiveCoverage?.eventId === indexable.eventId) {
            await client.setSyncHead(roomId, indexable.eventId);
          }
          return;
        }

        const room = mx.getRoom(roomId);
        const newestLiveCoverage = room !== null ? getNewestLiveCoverageEvent(room, myUserId) : null;
        if (newestLiveCoverage && newestLiveCoverage.eventId !== indexable.eventId) {
          return;
        }

        const ordering =
          room !== null ? getKnownEventOrdering(room, status.syncHeadEventId, indexable.eventId) : null;
        if (ordering !== null) {
          if (ordering < 0) {
            await client.setSyncHead(roomId, indexable.eventId);
          } else if (ordering > 0) {
            const syncHeadTs =
              room !== null ? getKnownEventTimestamp(room, status.syncHeadEventId) : null;
            logSyncHeadRegressionAttempt(
              'live_event_ordering',
              roomId,
              status.syncHeadEventId,
              syncHeadTs,
              indexable.eventId,
              indexable.originServerTs,
              ordering
            );
          }
          return;
        }

        const syncHeadTs =
          room !== null ? getKnownEventTimestamp(room, status.syncHeadEventId) : null;
        if (syncHeadTs !== null && indexable.originServerTs <= syncHeadTs) {
          logSyncHeadRegressionAttempt(
            'live_event_timestamp',
            roomId,
            status.syncHeadEventId,
            syncHeadTs,
            indexable.eventId,
            indexable.originServerTs,
            ordering
          );
          return;
        }

        await client.scheduleGapAndAdvanceSyncHead(
          roomId,
          indexable.eventId,
          indexable.eventId,
          gapStartToken
        );

        const nextStatus = await client.getRoomStatus(roomId);
        if (nextStatus?.syncHeadEventId !== indexable.eventId) {
          enqueueRoomReconcile(roomId, 0);
        }

        backfillManager.wake();
      } catch (err) {
        console.error('[MessageIndex] Failed to index event:', err);
      }
    };

    reconcileRoom = async (roomId: string): Promise<ReconcileStatus> => {
      await initPromise.catch(() => undefined);
      if (!client.isPersistentStorageAvailable()) return 'done';

      const room = mx.getRoom(roomId);
      if (!room || !room.hasEncryptionStateEvent()) return 'done';

      const status = await client.getRoomStatus(roomId);
      if (!status?.backfetchEnabled) return 'done';

      const myUserId = mx.getUserId();
      if (!myUserId) return 'pending';

      const liveTimeline = room.getLiveTimeline();
      const liveEvents = liveTimeline.getEvents();
      if (liveEvents.length === 0) return 'pending';

      const editUpdates: Promise<void>[] = [];
      const indexables = liveEvents.flatMap((mEvent) => {
        const editedEventId = getEditedEventId(mEvent);
        if (editedEventId) {
          const editContent = getEditContent(mEvent);
          if (editContent) {
            editUpdates.push(client.updateEventContent(editedEventId, editContent));
          }
          return [];
        }

        const indexable = extractIndexableEvent(mEvent, myUserId);
        return indexable ? [indexable] : [];
      });

      if (editUpdates.length > 0) {
        await Promise.all(editUpdates);
      }

      if (indexables.length === 0) return 'done';

      const coverageEvents = indexables.filter(isCoverageEvent);
      if (coverageEvents.length === 0) {
        await client.indexEvents(indexables);
        return 'done';
      }

      const oldestLiveEventId = coverageEvents[0]?.eventId;
      const newestLiveEventId = coverageEvents[coverageEvents.length - 1]?.eventId;
      if (!oldestLiveEventId || !newestLiveEventId) return 'done';

      await client.indexEvents(indexables);

      if (!status.syncHeadEventId) {
        await client.setBackfetchEnabled(roomId, true, newestLiveEventId);
        backfillManager.wake();
        return 'done';
      }

      const newestOrdering = getKnownEventOrdering(room, status.syncHeadEventId, newestLiveEventId);
      if (newestOrdering !== null) {
        if (newestOrdering < 0) {
          await client.setSyncHead(roomId, newestLiveEventId);
        } else if (newestOrdering > 0) {
          const syncHeadTs = getKnownEventTimestamp(room, status.syncHeadEventId);
          const newestLiveTs = coverageEvents[coverageEvents.length - 1]?.originServerTs ?? null;
          logSyncHeadRegressionAttempt(
            'reconcile_ordering',
            roomId,
            status.syncHeadEventId,
            syncHeadTs,
            newestLiveEventId,
            newestLiveTs ?? Number.NaN,
            newestOrdering
          );
        }
        return 'done';
      }

      const syncHeadTs = getKnownEventTimestamp(room, status.syncHeadEventId);
      const newestLiveTs = coverageEvents[coverageEvents.length - 1]?.originServerTs ?? null;
      if (
        syncHeadTs !== null &&
        typeof newestLiveTs === 'number' &&
        Number.isFinite(newestLiveTs) &&
        newestLiveTs <= syncHeadTs
      ) {
        logSyncHeadRegressionAttempt(
          'reconcile_timestamp',
          roomId,
          status.syncHeadEventId,
          syncHeadTs,
          newestLiveEventId,
          newestLiveTs,
          newestOrdering
        );
        return 'done';
      }

      const gapStartToken = liveTimeline.getPaginationToken(Direction.Backward) ?? null;
      await client.scheduleGapAndAdvanceSyncHead(
        roomId,
        oldestLiveEventId,
        newestLiveEventId,
        gapStartToken
      );

      const nextStatus = await client.getRoomStatus(roomId);
      if (nextStatus?.syncHeadEventId !== newestLiveEventId) {
        return 'pending';
      }

      backfillManager.wake();
      return 'done';
    };

    const handleTimelineEvent: RoomEventHandlerMap[RoomEvent.Timeline] = (
      mEvent,
      room,
      _toStartOfTimeline,
      _removed,
      data
    ) => {
      if (!room || !data.liveEvent) return;
      if (!room.hasEncryptionStateEvent()) return;
      if (!client.isPersistentStorageAvailable()) return;

      const { roomId } = room;
      const gapStartToken = data.timeline.getPaginationToken(Direction.Backward) ?? null;

      if (mEvent.isEncrypted() && !mEvent.getContent()?.body) {
        const handleDecrypted = () => {
          mEvent.removeListener(MatrixEventEvent.Decrypted, handleDecrypted);
          enqueueRoomWork(roomId, () => processEvent(mEvent, roomId, gapStartToken));
        };
        mEvent.on(MatrixEventEvent.Decrypted, handleDecrypted);
      } else {
        enqueueRoomWork(roomId, () => processEvent(mEvent, roomId, gapStartToken));
      }
    };

    const handleRedaction: RoomEventHandlerMap[RoomEvent.Redaction] = (mEvent, room) => {
      if (!room) return;
      if (!room.hasEncryptionStateEvent()) return;
      if (!client.isPersistentStorageAvailable()) return;

      const redactedEventId = mEvent.event.redacts;
      if (redactedEventId) {
        client.deleteEvent(room.roomId, redactedEventId).catch((err) => {
          console.error('[MessageIndex] Failed to delete redacted event:', err);
        });
      }
    };

    const handleLocalEchoUpdated: RoomEventHandlerMap[RoomEvent.LocalEchoUpdated] = (
      mEvent,
      room,
      oldEventId
    ) => {
      if (!room || typeof oldEventId !== 'string' || oldEventId.length === 0) return;
      if (!room.hasEncryptionStateEvent()) return;
      if (!client.isPersistentStorageAvailable()) return;

      const newEventId = mEvent.getId();
      if (!newEventId || newEventId === oldEventId) return;

      enqueueRoomWork(room.roomId, async () => {
        await initPromise.catch(() => undefined);
        if (!client.isPersistentStorageAvailable()) return;
        await client.replaceEventId(room.roomId, oldEventId, newEventId);
      });
    };

    mx.on(RoomEvent.Timeline, handleTimelineEvent);
    mx.on(RoomEvent.Redaction, handleRedaction);
    mx.on(RoomEvent.LocalEchoUpdated, handleLocalEchoUpdated);
    requestRoomReconcileHandler = (roomId) => {
      if (disposed) return;
      enqueueRoomReconcile(roomId, 0);
    };

    initPromise
      .then(async () => {
        if (disposed) return;
        if (!client.isPersistentStorageAvailable()) {
          return;
        }

        backfillManager.start();

        const enabledRoomIds = await Promise.all(
          mx.getRooms()
            .filter((room) => room.hasEncryptionStateEvent())
            .map(async (room) => {
              const roomStatus = await client.getRoomStatus(room.roomId);
              return roomStatus?.backfetchEnabled ? room.roomId : null;
            })
        );
        enabledRoomIds
          .filter((roomId): roomId is string => roomId !== null)
          .forEach((roomId) => enqueueRoomReconcile(roomId, 0));
      })
      .catch((err) => {
        console.error('[MessageIndex] Failed to initialize:', err);
      });

    return () => {
      disposed = true;
      backfillManager.stop();
      clearReconcileWakeTimer();
      pendingReconciles.clear();
      if (requestRoomReconcileHandler) {
        requestRoomReconcileHandler = null;
      }
      mx.removeListener(RoomEvent.Timeline, handleTimelineEvent);
      mx.removeListener(RoomEvent.Redaction, handleRedaction);
      mx.removeListener(RoomEvent.LocalEchoUpdated, handleLocalEchoUpdated);
    };
  }, [mx, encryptedSearchIndex]);

  return null;
}
