import type { EventItem } from '../../../../backend/protocol.gen';
import type { IReplyDraft } from '../../../state/room/roomInputDrafts';
import { getEventDisplayBody } from '../../../utils/room';
import { quotedEvent } from './messageEmojis';

/** The event a reply quotes: a message, sticker or poll as it is quoted, else any event with content. */
const quotedOf = (
  item: EventItem
): { eventType: string; content: Record<string, unknown> } | undefined => {
  const quoted = quotedEvent(item);
  if (quoted) return quoted;
  const { body } = item;
  if (!('eventType' in body) || !('content' in body)) return undefined;
  const { content } = body;
  if (!content || typeof content !== 'object' || Array.isArray(content)) return undefined;
  return { eventType: body.eventType, content };
};

export const replyDraftOf = (item: EventItem, startThread?: boolean): IReplyDraft | undefined => {
  const { eventId } = item;
  const quoted = quotedOf(item);
  if (!eventId || !quoted) return undefined;
  const { content } = quoted;
  const displayBody = getEventDisplayBody(quoted.eventType, content);
  if (!displayBody) return undefined;
  return {
    userId: item.sender,
    eventId,
    body: displayBody,
    formattedBody: typeof content.formatted_body === 'string' ? content.formatted_body : undefined,
    threadRoot: startThread ? eventId : item.threadRoot,
  };
};
