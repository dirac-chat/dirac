import { useEffect } from 'react';
import {
  MatrixEventEvent,
  RoomEvent,
  RoomEventHandlerMap,
  MatrixEvent,
} from 'matrix-js-sdk';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { getMessageIndexClient } from './MessageIndexClient';
import { getBackfillManager } from './BackfillManager';
import { extractIndexableEvent, getEditedEventId, getEditContent } from './eventExtractor';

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

    const fillGapIfNeeded = async (roomId: string) => {
      const status = await client.getRoomStatus(roomId);
      if (!status?.backfetchEnabled || !status.syncHeadEventId) return;

      const room = mx.getRoom(roomId);
      const hasSyncHeadInLiveTimeline =
        room?.getLiveTimeline().getEvents()
          .some((evt) => evt.getId() === status.syncHeadEventId) ?? false;
      if (hasSyncHeadInLiveTimeline) return;

      await backfillManager.startGapFill(roomId, status.syncHeadEventId);
    };

    const resumeContinuousBackfillIfNeeded = async (roomId: string) => {
      const status = await client.getRoomStatus(roomId);
      if (!status?.backfetchEnabled || status.isBackwardComplete) return;
      if (backfillManager.isRunning(roomId)) return;
      await backfillManager.startBackfill(roomId);
    };

    const processEvent = async (mEvent: MatrixEvent, roomId: string) => {
      await initPromise.catch(() => undefined);
      if (!client.isPersistentStorageAvailable()) return;

      const myUserId = mx.getUserId();
      if (!myUserId) return;

      // Handle edits (m.replace)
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
      if (indexable) {
        try {
          await client.indexEvents([indexable]);
          await client.setSyncHead(roomId, indexable.eventId);
        } catch (err) {
          console.error('[MessageIndex] Failed to index event:', err);
        }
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
        // Event not yet decrypted — wait for decryption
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
          await fillGapIfNeeded(roomId);
        } catch (err) {
          console.error('[MessageIndex] Failed to fill sync gap:', err);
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

    client
      .init(userId)
      .then(() => {
        if (disposed) return;
        if (!client.isPersistentStorageAvailable()) {
          setEncryptedSearchIndex(false);
          return;
        }

        mx.getRooms().forEach((room) => {
          if (!room.hasEncryptionStateEvent()) return;
          enqueueRoomWork(room.roomId, async () => {
            try {
              await resumeContinuousBackfillIfNeeded(room.roomId);
            } catch (err) {
              console.error('[MessageIndex] Failed to resume continuous backfill:', err);
            }
          });
        });
      })
      .catch((err) => {
        console.error('[MessageIndex] Failed to initialize:', err);
      });

    return () => {
      disposed = true;
      mx.removeListener(RoomEvent.Timeline, handleTimelineEvent);
      mx.removeListener(RoomEvent.Redaction, handleRedaction);
      mx.removeListener(RoomEvent.TimelineReset, handleTimelineReset);
    };
  }, [mx, encryptedSearchIndex, setEncryptedSearchIndex]);

  return null;
}
