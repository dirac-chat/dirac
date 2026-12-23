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
import { hasSpoiler, wordsWithoutSpoilers } from './spoilers';

/**
 * Every space the room is in, directly or around those, never the room itself.
 * Each comes with all that is around it before the next: a room opens in the
 * first of its spaces.
 */
export const getAllParents = (roomToParents: RoomToParents, roomId: string): Set<string> => {
  const found = new Set<string>();
  const parentsOf = (id: string) => Array.from(roomToParents.get(id) ?? []).reverse();
  /** The next at the end. */
  const waiting = parentsOf(roomId);
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    if (id !== roomId && !found.has(id)) {
      found.add(id);
      waiting.push(...parentsOf(id));
    }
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

/**
 * A formatted message without the quote that older clients put before a reply:
 * what follows the last end of one.
 */
export const trimReplyFromFormattedBody = (formattedBody: string): string =>
  formattedBody.split('</mx-reply>').pop() ?? '';

type EventContent = Record<string, unknown>;

const pollWords = (content: EventContent) =>
  ['Poll', readPollStart(content)?.question].filter(Boolean).join(': ');
const pollEndWords = (content: EventContent) => textOf(content) ?? 'Poll ended';

/** What is said of an event that has no text of its own, by its type. */
const EVENT_WORDS = new Map<string, (content: EventContent) => string>([
  [StablePollStart, pollWords],
  [MessageEvent.PollStart, pollWords],
  [StablePollEnd, pollEndWords],
  [MessageEvent.PollEnd, pollEndWords],
  [MessageEvent.Sticker, () => 'Sticker'],
]);

/**
 * The plain text of a message, for where it shows without its formatting: a
 * spoiler, which only the formatted text knows of, is told by its name.
 */
export const plainBodyOf = ({ body, formatted_body: formatted }: EventContent) => {
  if (typeof body !== 'string') return undefined;
  return hasSpoiler(formatted) ? wordsWithoutSpoilers(formatted) : body;
};

/** The words that stand for an event where only its text is shown. */
export const getEventDisplayBody = (eventType: string, content: EventContent): string | undefined =>
  plainBodyOf(content) || EVENT_WORDS.get(eventType)?.(content);

type Mentions = { user_ids?: string[]; room?: boolean };

/** The `m.mentions` of a message. */
export const getMentionContent = (userIds: string[], room: boolean): Mentions => ({
  ...(userIds.length > 0 && { user_ids: userIds }),
  ...(room && { room: true }),
});
