import { EventType, MatrixEvent, RelationType } from 'matrix-js-sdk';
import { KeywordMatchMode, NotificationTraits } from './types';
import { isNotificationEvent } from '../utils/room';
import { getMatchedKeywords, getNotificationText, matchesNotificationText } from './matching';
import { hasExplicitUserMention } from './mentions';

export const getNotificationTraits = ({
  content,
  myUserId,
  displayName,
  username,
  keywords,
  keywordMatchMode,
  previousContent,
  isRegularMessage,
  isEdit = false,
}: {
  content: Record<string, unknown>;
  myUserId?: string | null;
  displayName?: string | null;
  username?: string | null;
  keywords: string[];
  keywordMatchMode?: KeywordMatchMode;
  previousContent?: Record<string, unknown>;
  isRegularMessage: boolean;
  isEdit?: boolean;
}): NotificationTraits => {
  // Names and @room text stay silent on edits; explicit mentions use the delta.
  const body = isEdit ? '' : getNotificationText(content);
  const replacement = content['m.new_content'];
  const keywordContent = isEdit ? replacement : content;
  const previousKeywords = new Set(
    previousContent ? getMatchedKeywords(previousContent, keywords, keywordMatchMode) : []
  );
  const matchedKeywords =
    (!isEdit || previousContent) &&
    typeof keywordContent === 'object' &&
    keywordContent !== null &&
    !Array.isArray(keywordContent)
      ? getMatchedKeywords(keywordContent as Record<string, unknown>, keywords, keywordMatchMode)
      : [];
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

  return {
    isRegularMessage: isRegularMessage && !isEdit,
    userMention:
      !!myUserId &&
      (isEdit ? mentionUserIds.includes(myUserId) : hasExplicitUserMention(content, myUserId)),
    displayNameMention: matchesNotificationText(body, displayName),
    usernameMention: matchesNotificationText(body, username),
    roomMention,
    atRoomMention: matchesNotificationText(body, '@room'),
    keywordMatch: matchedKeywords.some((keyword) => !previousKeywords.has(keyword)),
  };
};

export const isNotificationEdit = (event: MatrixEvent): boolean =>
  (event.getRelation()?.rel_type ?? event.getWireContent()['m.relates_to']?.rel_type) ===
  RelationType.Replace;

export const shouldTrackNotificationEvent = (
  event: MatrixEvent,
  myUserId: string | null,
  includeThreads = false
): boolean => {
  const sender = event.getSender();
  if (!sender || sender === myUserId || event.isRedacted()) return false;
  if (isNotificationEvent(event, includeThreads)) return true;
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
