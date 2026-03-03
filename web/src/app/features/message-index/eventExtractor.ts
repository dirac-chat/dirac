import { MatrixEvent } from 'matrix-js-sdk';
import type { IndexableEvent } from './types';

export function extractIndexableEvent(
  event: MatrixEvent,
  myUserId: string
): IndexableEvent | null {
  const eventId = event.getId();
  const roomId = event.getRoomId();
  const sender = event.getSender();
  const type = event.getType();

  if (!eventId || !roomId || !sender) return null;

  // Only index message-like events
  if (type !== 'm.room.message' && type !== 'm.sticker') return null;

  // Skip redacted events
  if (event.isRedacted()) return null;

  const content = event.getContent();
  const newContent = content?.['m.new_content'];
  const effectiveContent = newContent ?? content;

  const body = effectiveContent?.body;
  const formattedBody = effectiveContent?.formatted_body;
  const msgtype = effectiveContent?.msgtype;

  // Check mentions
  const mentions = effectiveContent?.['m.mentions'];
  const mentionsRoom = !!mentions?.room;
  const mentionUserIds: string[] = mentions?.user_ids ?? [];
  const mentionsUser = mentionUserIds.includes(myUserId)
    || (typeof body === 'string' && body.includes(myUserId))
    || (typeof formattedBody === 'string' && formattedBody.includes(myUserId));

  // Check relations
  const relation = content?.['m.relates_to'];
  const relationType = relation?.rel_type;
  const threadRootId = relationType === 'm.thread' ? relation?.event_id : undefined;
  const replyToEventId = relation?.['m.in_reply_to']?.event_id;

  return {
    eventId,
    roomId,
    sender,
    originServerTs: event.getTs(),
    type,
    msgtype,
    body: typeof body === 'string' ? body : undefined,
    formattedBody: typeof formattedBody === 'string' ? formattedBody : undefined,
    mentionsRoom,
    mentionsUser,
    mentionUserIds: mentionUserIds.length > 0 ? mentionUserIds : undefined,
    threadRootId,
    replyToEventId,
    relationType,
  };
}

export function getEditedEventId(event: MatrixEvent): string | undefined {
  const relation = event.getContent()?.['m.relates_to'];
  if (relation?.rel_type === 'm.replace') {
    return relation.event_id;
  }
  return undefined;
}

export function getEditContent(
  event: MatrixEvent
): { body: string; formattedBody?: string } | null {
  const content = event.getContent();
  const newContent = content?.['m.new_content'];
  if (!newContent) return null;
  const body = newContent.body;
  if (typeof body !== 'string') return null;
  return {
    body,
    formattedBody: typeof newContent.formatted_body === 'string'
      ? newContent.formatted_body
      : undefined,
  };
}
