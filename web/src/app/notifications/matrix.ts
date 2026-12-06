import { KeywordMatchMode, NotificationTraits } from './types';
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
