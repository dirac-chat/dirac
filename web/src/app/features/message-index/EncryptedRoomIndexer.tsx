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
import { extractIndexableEvent, getEditedEventId, getEditContent } from './eventExtractor';

export function EncryptedRoomIndexer() {
  const mx = useMatrixClient();
  const [encryptedSearchIndex] = useSetting(settingsAtom, 'encryptedSearchIndex');

  useEffect(() => {
    if (!encryptedSearchIndex) return undefined;

    const client = getMessageIndexClient();
    const userId = mx.getUserId();
    if (!userId) return undefined;

    // Initialize the database
    client.init(userId).catch((err) => {
      console.error('[MessageIndex] Failed to initialize:', err);
    });

    const processEvent = (mEvent: MatrixEvent) => {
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
        client.indexEvents([indexable]).catch((err) => {
          console.error('[MessageIndex] Failed to index event:', err);
        });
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

      if (mEvent.isEncrypted() && !mEvent.getContent()?.body) {
        // Event not yet decrypted — wait for decryption
        const handleDecrypted = () => {
          mEvent.removeListener(MatrixEventEvent.Decrypted, handleDecrypted);
          processEvent(mEvent);
        };
        mEvent.on(MatrixEventEvent.Decrypted, handleDecrypted);
      } else {
        processEvent(mEvent);
      }
    };

    const handleRedaction: RoomEventHandlerMap[RoomEvent.Redaction] = (mEvent, room) => {
      if (!room) return;
      if (!room.hasEncryptionStateEvent()) return;

      const redactedEventId = mEvent.event.redacts;
      if (redactedEventId) {
        client.deleteEvent(room.roomId, redactedEventId).catch((err) => {
          console.error('[MessageIndex] Failed to delete redacted event:', err);
        });
      }
    };

    mx.on(RoomEvent.Timeline, handleTimelineEvent);
    mx.on(RoomEvent.Redaction, handleRedaction);

    return () => {
      mx.removeListener(RoomEvent.Timeline, handleTimelineEvent);
      mx.removeListener(RoomEvent.Redaction, handleRedaction);
    };
  }, [mx, encryptedSearchIndex]);

  return null;
}
