import { EventType, MatrixEvent, RelationType } from 'matrix-js-sdk';
import { NotificationTraits } from './types';
import { isNotificationEvent } from '../utils/room';

const getLowercaseBody = (content: Record<string, unknown>): string => {
  const body = typeof content.body === 'string' ? content.body : '';
  const formattedBody =
    typeof content.formatted_body === 'string' ? content.formatted_body : '';

  return `${body}\n${formattedBody}`.toLowerCase();
};

export const getNotificationTraits = ({
  content,
  myUserId,
  displayName,
  username,
  keywords,
  isRegularMessage,
  isEdit = false,
}: {
  content: Record<string, unknown>;
  myUserId?: string | null;
  displayName?: string | null;
  username?: string | null;
  keywords: string[];
  isRegularMessage: boolean;
  isEdit?: boolean;
}): NotificationTraits => {
  // An edit's body contains the whole revised message. Matching names/keywords
  // there would re-notify on every typo fix; only its explicit mention delta
  // is eligible to trigger an alert.
  const body = isEdit ? '' : getLowercaseBody(content);
  const mentions = content['m.mentions'];
  const mentionUserIds =
    typeof mentions === 'object' &&
    mentions !== null &&
    Array.isArray((mentions as Record<string, unknown>).user_ids)
      ? ((mentions as Record<string, unknown>).user_ids as string[])
      : [];
  const roomMention =
    typeof mentions === 'object' &&
    mentions !== null &&
    (mentions as Record<string, unknown>).room === true;

  const normalizedDisplayName = displayName?.trim().toLowerCase();
  const normalizedUsername = username?.trim().toLowerCase();

  return {
    isRegularMessage: isRegularMessage && !isEdit,
    userMention: !!myUserId && mentionUserIds.includes(myUserId),
    displayNameMention: !!normalizedDisplayName && normalizedDisplayName.length > 0
      ? body.includes(normalizedDisplayName)
      : false,
    usernameMention: !!normalizedUsername && normalizedUsername.length > 0
      ? body.includes(normalizedUsername)
      : false,
    roomMention,
    atRoomMention: body.includes('@room'),
    keywordMatch: keywords.some((keyword) => {
      const normalizedKeyword = keyword.trim().toLowerCase();
      return normalizedKeyword.length > 0 && body.includes(normalizedKeyword);
    }),
  };
};

export const isNotificationEdit = (event: MatrixEvent): boolean =>
  (event.getRelation()?.rel_type ?? event.getWireContent()['m.relates_to']?.rel_type) ===
  RelationType.Replace;

export const shouldTrackNotificationEvent = (event: MatrixEvent, myUserId: string | null): boolean => {
  const sender = event.getSender();
  if (!sender || sender === myUserId || event.isRedacted()) return false;
  if (isNotificationEvent(event)) return true;
  if (!isNotificationEdit(event)) return false;
  // Encrypted edits must reach the decryption listener before their mentions
  // can be inspected. Keep edits out of the shared room-unread event filter.
  if (event.getType() === EventType.RoomMessageEncrypted) return true;
  const newContent = event.getContent()['m.new_content'];
  return (
    event.getType() === EventType.RoomMessage &&
    typeof newContent === 'object' &&
    newContent !== null &&
    !Array.isArray(newContent)
  );
};

