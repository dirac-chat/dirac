import { useEffect } from 'react';
import {
  Direction,
  MatrixEvent,
  MatrixEventEvent,
  RoomEvent,
  RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { getBackfillManager } from './BackfillManager';
import { getMessageIndexClient } from './MessageIndexClient';
import { extractIndexableEvent, getEditContent, getEditedEventId } from './eventExtractor';

export function EncryptedRoomIndexer() {
  const mx = useMatrixClient();
  const [encryptedSearchIndex, setEncryptedSearchIndex] = useSetting(
    settingsAtom,
    'encryptedSearchIndex'
  );

  useEffect(() => {
    if (!encryptedSearchIndex) return undefined;

    const client = getMessageIndexClient();
    const backfillManager = getBackfillManager(mx);
    const userId = mx.getUserId();
    if (!userId) return undefined;

    const roomQueue = new Map<string, Promise<void>>();
    let disposed = false;
    let reconcileTimer: number | null = null;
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

    const processEvent = async (mEvent: MatrixEvent, roomId: string, gapStartToken: string | null) => {
      await initPromise.catch(() => undefined);
      if (!client.isPersistentStorageAvailable()) return;

      const myUserId = mx.getUserId();
      if (!myUserId) return;

      const editedEventId = getEditedEventId(mEvent);
      if (editedEventId) {
        const editContent = getEditContent(mEvent);
        if (editContent) {
          client
            .updateEventBody(editedEventId, editContent.body, editContent.formattedBody)
            .catch((err) => {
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

        const status = await client.getRoomStatus(roomId);
        if (!status?.backfetchEnabled) return;

        if (!status.syncHeadEventId) {
          await client.setSyncHead(roomId, indexable.eventId);
          return;
        }

        const room = mx.getRoom(roomId);
        const hasSyncHeadInLiveTimeline =
          room?.getLiveTimeline().getEvents()
            .some((evt) => evt.getId() === status.syncHeadEventId) ?? false;

        if (hasSyncHeadInLiveTimeline) {
          await client.setSyncHead(roomId, indexable.eventId);
          return;
        }

        await client.scheduleGapAndAdvanceSyncHead(
          roomId,
          indexable.eventId,
          indexable.eventId,
          gapStartToken
        );
        backfillManager.wake();
      } catch (err) {
        console.error('[MessageIndex] Failed to index event:', err);
      }
    };

    const reconcileRoom = async (roomId: string) => {
      await initPromise.catch(() => undefined);
      if (!client.isPersistentStorageAvailable()) return;

      const room = mx.getRoom(roomId);
      if (!room || !room.hasEncryptionStateEvent()) return;

      const status = await client.getRoomStatus(roomId);
      if (!status?.backfetchEnabled) return;

      const myUserId = mx.getUserId();
      if (!myUserId) return;

      const liveTimeline = room.getLiveTimeline();
      const liveEvents = liveTimeline.getEvents();
      if (liveEvents.length === 0) return;

      const editUpdates: Promise<void>[] = [];
      const indexables = liveEvents.flatMap((mEvent) => {
        const editedEventId = getEditedEventId(mEvent);
        if (editedEventId) {
          const editContent = getEditContent(mEvent);
          if (editContent) {
            editUpdates.push(
              client.updateEventBody(editedEventId, editContent.body, editContent.formattedBody)
            );
          }
          return [];
        }

        const indexable = extractIndexableEvent(mEvent, myUserId);
        return indexable ? [indexable] : [];
      });

      if (editUpdates.length > 0) {
        await Promise.all(editUpdates);
      }

      if (indexables.length === 0) return;

      const oldestLiveEventId = indexables[0]?.eventId;
      const newestLiveEventId = indexables[indexables.length - 1]?.eventId;
      if (!oldestLiveEventId || !newestLiveEventId) return;

      const hasSyncHeadInLiveTimeline =
        status.syncHeadEventId !== null &&
        liveEvents.some((evt) => evt.getId() === status.syncHeadEventId);
      const needsReconcile =
        !status.syncHeadEventId || !hasSyncHeadInLiveTimeline || status.syncHeadEventId !== newestLiveEventId;
      if (!needsReconcile) return;

      await client.indexEvents(indexables);

      if (!status.syncHeadEventId) {
        await client.setBackfetchEnabled(roomId, true, newestLiveEventId);
        backfillManager.wake();
        return;
      }

      if (hasSyncHeadInLiveTimeline) {
        await client.setSyncHead(roomId, newestLiveEventId);
        return;
      }

      const gapStartToken = liveTimeline.getPaginationToken(Direction.Backward) ?? null;
      await client.scheduleGapAndAdvanceSyncHead(
        roomId,
        oldestLiveEventId,
        newestLiveEventId,
        gapStartToken
      );
      backfillManager.wake();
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

    mx.on(RoomEvent.Timeline, handleTimelineEvent);
    mx.on(RoomEvent.Redaction, handleRedaction);

    initPromise
      .then(async () => {
        if (disposed) return;
        if (!client.isPersistentStorageAvailable()) {
          setEncryptedSearchIndex(false);
          return;
        }

        backfillManager.start();

        const reconcileAllRooms = () => {
          if (disposed) return;
          mx.getRooms()
            .filter((room) => room.hasEncryptionStateEvent())
            .forEach((room) => {
              enqueueRoomWork(room.roomId, () => reconcileRoom(room.roomId));
            });
        };

        reconcileAllRooms();
        reconcileTimer = window.setInterval(reconcileAllRooms, 10_000);
      })
      .catch((err) => {
        console.error('[MessageIndex] Failed to initialize:', err);
      });

    return () => {
      disposed = true;
      backfillManager.stop();
      if (reconcileTimer !== null) {
        window.clearInterval(reconcileTimer);
        reconcileTimer = null;
      }
      mx.removeListener(RoomEvent.Timeline, handleTimelineEvent);
      mx.removeListener(RoomEvent.Redaction, handleRedaction);
    };
  }, [mx, encryptedSearchIndex, setEncryptedSearchIndex]);

  return null;
}
