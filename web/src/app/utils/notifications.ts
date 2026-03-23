import { MatrixClient, NotificationCountType, ReceiptType, Room } from 'matrix-js-sdk';

type MarkAsReadOptions = {
  threadId?: string;
  clearThreads?: boolean;
};

const getLatestNonSendingEvent = (room: Room, threadId?: string) => {
  const timelineEvents = threadId
    ? room.getThread(threadId)?.liveTimeline.getEvents()
    : room.getLiveTimeline().getEvents();

  if (!timelineEvents || timelineEvents.length === 0) return null;
  for (let i = timelineEvents.length - 1; i >= 0; i -= 1) {
    const latestEvent = timelineEvents[i];
    if (!latestEvent.isSending()) return latestEvent;
  }
  return null;
};

const getLatestEventForRoomReceipt = (room: Room, clearThreads: boolean) => {
  let latestEvent = getLatestNonSendingEvent(room);
  if (!clearThreads) return latestEvent;

  room.getThreads().forEach((thread) => {
    const threadUnreadTotal = room.getThreadUnreadNotificationCount(thread.id, NotificationCountType.Total);
    const threadUnreadHighlight = room.getThreadUnreadNotificationCount(
      thread.id,
      NotificationCountType.Highlight
    );
    if (threadUnreadTotal <= 0 && threadUnreadHighlight <= 0) return;

    const threadLatestEvent = getLatestNonSendingEvent(room, thread.id);
    if (!threadLatestEvent) return;
    if (!latestEvent || threadLatestEvent.getTs() > latestEvent.getTs()) {
      latestEvent = threadLatestEvent;
    }
  });

  return latestEvent;
};

export async function markAsRead(
  mx: MatrixClient,
  roomId: string,
  privateReceipt: boolean,
  options: MarkAsReadOptions = {}
) {
  const room = mx.getRoom(roomId);
  if (!room) return;
  const receiptType = privateReceipt ? ReceiptType.ReadPrivate : ReceiptType.Read;

  if (options.threadId) {
    const latestThreadEvent = getLatestNonSendingEvent(room, options.threadId);
    if (!latestThreadEvent) return;
    await mx.sendReadReceipt(latestThreadEvent, receiptType, false);
    return;
  }

  const clearThreads = options.clearThreads ?? false;
  const latestEvent = getLatestEventForRoomReceipt(room, clearThreads);
  if (!latestEvent) return;
  const latestEventId = latestEvent.getId();
  if (!latestEventId) return;

  if (privateReceipt) {
    await mx.setRoomReadMarkers(roomId, latestEventId, undefined, latestEvent);
    return;
  }

  await mx.setRoomReadMarkers(roomId, latestEventId, latestEvent);
}
