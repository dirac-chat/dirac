import type { Unread } from '../../../types/matrix/room';

type Counts = Pick<Unread, 'total' | 'highlight' | 'invites'>;

const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? '' : 's'}`;

/**
 * What an unread mark says in words: "3 unread messages", "2 mentions", or
 * "unread" where it shows no number. Mentions among more messages are told
 * beside them. Undefined for what is read.
 */
export const unreadWords = (unread: Counts | undefined): string | undefined => {
  if (!unread) return undefined;
  const invites = unread.invites ?? 0;
  const messages = unread.total - invites;
  const mentions = unread.highlight - invites;
  const words = [
    messages > mentions && counted(messages, 'unread message'),
    mentions > 0 && counted(mentions, 'mention'),
    invites > 0 && counted(invites, 'invite'),
  ].filter(Boolean);
  return words.join(', ') || 'unread';
};

/** The name of a tile or a button with an unread mark on it. */
export const nameWithUnread = (name: string, unread: Counts | undefined): string => {
  const words = unreadWords(unread);
  return words ? `${name}, ${words}` : name;
};
