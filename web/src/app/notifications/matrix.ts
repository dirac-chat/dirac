import { MatrixEvent } from 'matrix-js-sdk';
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
}: {
  content: Record<string, unknown>;
  myUserId?: string | null;
  displayName?: string | null;
  username?: string | null;
  keywords: string[];
  isRegularMessage: boolean;
}): NotificationTraits => {
  const body = getLowercaseBody(content);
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
    isRegularMessage,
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

export const shouldTrackNotificationEvent = (event: MatrixEvent, myUserId: string | null): boolean => {
  const sender = event.getSender();
  return !!sender && sender !== myUserId && isNotificationEvent(event);
};

