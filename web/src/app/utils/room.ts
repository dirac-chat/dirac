import type { IconName, IconSrc } from 'folds';
import {
  JoinRule,
  MessageEvent,
  RoomToParents,
  RoomType,
  StablePollEnd,
  StablePollStart,
} from '../../types/matrix/room';
import { readPollStart, textOf } from './pollContent';

/** Every space the room is in, directly or around those, never the room itself. */
export const getAllParents = (roomToParents: RoomToParents, roomId: string): Set<string> => {
  const found = new Set<string>();
  const waiting = [roomId];
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    roomToParents.get(id)?.forEach((parent) => {
      if (parent === roomId || found.has(parent)) return;
      found.add(parent);
      waiting.push(parent);
    });
  }
  return found;
};

/** Adds a space to the parents of its rooms, in the map given. */
export const mapParentWithChildren = (
  roomToParents: RoomToParents,
  roomId: string,
  children: string[]
): void => {
  const around = getAllParents(roomToParents, roomId);
  children.forEach((child) => {
    // A space inside itself would be in no list of outermost spaces.
    if (child === roomId || around.has(child)) return;
    const parents = roomToParents.get(child);
    if (parents) parents.add(roomId);
    else roomToParents.set(child, new Set([roomId]));
  });
};

/** The outermost of the spaces the room is in. */
export const getOrphanParents = (roomToParents: RoomToParents, roomId: string): string[] =>
  Array.from(getAllParents(roomToParents, roomId)).filter(
    (parent) => !roomToParents.get(parent)?.size
  );

type RoomIcons = { open: IconName; closed: IconName; other: IconName };

const ROOM_ICONS: RoomIcons = { open: 'HashGlobe', closed: 'HashLock', other: 'Hash' };
const SPACE_ICONS: RoomIcons = { open: 'SpaceGlobe', closed: 'SpaceLock', other: 'Space' };
const CLOSED_RULES: (string | undefined)[] = [JoinRule.Invite, JoinRule.Knock, JoinRule.Private];

/** The icon that tells the kind of a room and who may join it. */
export const getRoomIconSrc = (
  icons: Record<IconName, IconSrc>,
  roomType?: string,
  joinRule?: string
): IconSrc => {
  if (roomType === RoomType.Call) return icons.VolumeHigh;
  const { open, closed, other } = roomType === RoomType.Space ? SPACE_ICONS : ROOM_ICONS;
  if (joinRule === JoinRule.Public) return icons[open];
  return icons[CLOSED_RULES.includes(joinRule) ? closed : other];
};

/**
 * A message without the quote that older clients put before a reply:
 * `> <someone> text`, any further lines that start with `>`, and an empty
 * line. The text comes from strangers and is read once, line by line.
 */
export const trimReplyFromBody = (body: string): string => {
  if (!body.startsWith('> <')) return body;
  let end = body.indexOf('\n');
  // The name has at least one character, so its end is at 4 or later.
  const named = body.slice(0, Math.max(end, 0)).indexOf('> ', 4);
  if (named === -1) return body;
  while (body[end + 1] === '>') {
    end = body.indexOf('\n', end + 1);
    if (end === -1) return body;
  }
  return body[end + 1] === '\n' ? body.slice(end + 2) : body;
};

const REPLY_END = '</mx-reply>';

/** A formatted message without the quote that older clients put before a reply. */
export const trimReplyFromFormattedBody = (formattedBody: string): string => {
  const end = formattedBody.lastIndexOf(REPLY_END);
  return end === -1 ? formattedBody : formattedBody.slice(end + REPLY_END.length);
};

/** The words that stand for an event where only its text is shown. */
export const getEventDisplayBody = (
  eventType: string,
  content: Record<string, unknown>
): string | undefined => {
  if (typeof content.body === 'string' && content.body) return content.body;
  switch (eventType) {
    case MessageEvent.Sticker:
      return 'Sticker';
    case MessageEvent.PollStart:
    case StablePollStart: {
      const question = readPollStart(content)?.question;
      return question ? `Poll: ${question}` : 'Poll';
    }
    case MessageEvent.PollEnd:
    case StablePollEnd:
      return textOf(content) ?? 'Poll ended';
    default:
      return undefined;
  }
};

type Mentions = { user_ids?: string[]; room?: boolean };

/** The `m.mentions` of a message. */
export const getMentionContent = (userIds: string[], room: boolean): Mentions => ({
  ...(userIds.length > 0 && { user_ids: userIds }),
  ...(room && { room: true }),
});
