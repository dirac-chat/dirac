import type { EventItem } from '../../../../backend/protocol.gen';
import type { IReplyDraft } from '../../../state/room/roomInputDrafts';
import { getEventDisplayBody } from '../../../utils/room';

export const replyDraftOf = (item: EventItem, startThread?: boolean): IReplyDraft | undefined => {
  const { eventId, body } = item;
  if (!eventId || !('eventType' in body) || !('content' in body)) return undefined;
  const { content } = body;
  if (!content || typeof content !== 'object' || Array.isArray(content)) return undefined;
  const displayBody = getEventDisplayBody(body.eventType, content);
  if (!displayBody) return undefined;
  return {
    userId: item.sender,
    eventId,
    body: displayBody,
    formattedBody:
      typeof content.formatted_body === 'string' ? content.formatted_body : undefined,
    threadRoot: startThread ? eventId : item.threadRoot,
  };
};
