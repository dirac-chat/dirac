import { useEffect } from 'react';
import { MatrixEvent, MatrixEventEvent, RoomEvent, RoomEventHandlerMap } from 'matrix-js-sdk';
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

    const processEvent = async (mEvent: MatrixEvent, roomId: string) => {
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
        await client.indexEvents([indexable]);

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

        await client.scheduleGapAndAdvanceSyncHead(roomId, indexable.eventId, indexable.eventId);
        backfillManager.wake();
      } catch (err) {
        console.error('[MessageIndex] Failed to index event:', err);
      }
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

      if (mEvent.isEncrypted() && !mEvent.getContent()?.body) {
        const handleDecrypted = () => {
          mEvent.removeListener(MatrixEventEvent.Decrypted, handleDecrypted);
          enqueueRoomWork(roomId, () => processEvent(mEvent, roomId));
        };
        mEvent.on(MatrixEventEvent.Decrypted, handleDecrypted);
      } else {
        enqueueRoomWork(roomId, () => processEvent(mEvent, roomId));
      }
    };

    const handleTimelineReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (room) => {
      if (!room) return;
      if (!room.hasEncryptionStateEvent()) return;
      if (!client.isPersistentStorageAvailable()) return;

      const { roomId } = room;
      enqueueRoomWork(roomId, async () => {
        try {
          const status = await client.getRoomStatus(roomId);
          if (!status?.backfetchEnabled || !status.syncHeadEventId) return;

          const hasSyncHeadInLiveTimeline = room.getLiveTimeline().getEvents()
            .some((evt) => evt.getId() === status.syncHeadEventId);
          if (hasSyncHeadInLiveTimeline) return;

          await client.scheduleGapToSyncHead(roomId);
          backfillManager.wake();
        } catch (err) {
          console.error('[MessageIndex] Failed to schedule sync gap fill:', err);
        }
      });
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
    mx.on(RoomEvent.TimelineReset, handleTimelineReset);

    initPromise
      .then(async () => {
        if (disposed) return;
        if (!client.isPersistentStorageAvailable()) {
          setEncryptedSearchIndex(false);
          return;
        }

        await Promise.all(
          mx.getRooms()
            .filter((room) => room.hasEncryptionStateEvent())
            .map(async (room) => {
              const liveEvents = room.getLiveTimeline().getEvents();
              const latestEventId = liveEvents[liveEvents.length - 1]?.getId();

              const status = await client.getRoomStatus(room.roomId);
              if (status?.backfetchEnabled) {
                await client.setBackfetchEnabled(room.roomId, true, latestEventId);

                const syncHead = status.syncHeadEventId ?? latestEventId;
                const hasSyncHeadInLiveTimeline = !!syncHead
                  && liveEvents.some((evt) => evt.getId() === syncHead);
                if (!hasSyncHeadInLiveTimeline) {
                  await client.scheduleGapToSyncHead(room.roomId);
                }
              }
            })
        );

        backfillManager.start();
      })
      .catch((err) => {
        console.error('[MessageIndex] Failed to initialize:', err);
      });

    return () => {
      disposed = true;
      backfillManager.stop();
      mx.removeListener(RoomEvent.Timeline, handleTimelineEvent);
      mx.removeListener(RoomEvent.Redaction, handleRedaction);
      mx.removeListener(RoomEvent.TimelineReset, handleTimelineReset);
    };
  }, [mx, encryptedSearchIndex, setEncryptedSearchIndex]);

  return null;
}
