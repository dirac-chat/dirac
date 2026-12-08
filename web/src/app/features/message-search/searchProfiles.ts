import type { RunCommand } from '../../../backend/hooks';
import { parseMatrixToUser } from '../../plugins/matrix-to';
import { StateEvent } from '../../../types/matrix/room';
import { homeserverStateReader } from '../../utils/homeserverState';
import type { SearchEvent } from './searchIndex';
import type { ResultGroup, ResultItem, SearchProfile } from './useMessageSearch';

const MATRIX_TO_LINK = /https?:\/\/matrix\.to\/#\/[^\s"'<>]+/g;

/**
 * The users a result names as mentions: the `matrix.to` links of the text it
 * is shown with (its latest edit's, when it has one), which draw as pills.
 */
export const mentionedUsers = (event: SearchEvent): string[] => {
  const content = event.content['m.new_content'] ?? event.content;
  const found = new Set<string>();
  [content?.formatted_body, content?.body].forEach((text) => {
    if (typeof text !== 'string') return;
    text.match(MATRIX_TO_LINK)?.forEach((link) => {
      const userId = parseMatrixToUser(link);
      if (userId) found.add(userId);
    });
  });
  return [...found];
};

type MemberContent = { displayname?: unknown; avatar_url?: unknown; membership?: unknown };
type MemberEvent = {
  type?: unknown;
  state_key?: unknown;
  content?: MemberContent;
  unsigned?: { prev_content?: MemberContent };
};
type MemberRead = {
  stored: Promise<MemberContent | undefined>;
  fetched?: Promise<MemberContent | undefined>;
  historical?: Promise<MemberContent | undefined>;
};

const departed = (content?: MemberContent) =>
  content?.membership === 'leave' || content?.membership === 'ban';

const memberContent = (event?: MemberEvent): MemberContent | undefined => {
  const content = event?.content;
  const previous = event?.unsigned?.prev_content;
  if (!content || !departed(content) || !previous) return content;
  return {
    ...content,
    avatar_url: content.avatar_url || previous.avatar_url,
    displayname: content.displayname || previous.displayname,
  };
};

const readHistoricalMember = async (
  command: RunCommand,
  roomId: string,
  eventId: string,
  userId: string
): Promise<MemberContent | undefined> => {
  // The member state at the hit still has the room profile when the latest
  // membership is a leave without a copy of the previous profile.
  const answer = (await command('raw.request', {
    method: 'GET',
    path: `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/context/${encodeURIComponent(
      eventId
    )}`,
    query: [
      ['limit', '0'],
      ['filter', JSON.stringify({ lazy_load_members: true })],
    ],
  }).catch(() => undefined)) as { state?: MemberEvent[] } | undefined;
  return Array.isArray(answer?.state)
    ? memberContent(
        answer.state.find(
          (event) => event?.type === StateEvent.RoomMember && event.state_key === userId
        )
      )
    : undefined;
};

/**
 * Uses the room's current member profile for each sender. A homeserver's
 * search profile can describe the person when they sent the message. If lazy
 * sync has not brought the member event, ask for that event alone.
 */
export const withStoredProfiles = async (
  command: RunCommand,
  groups: ResultGroup[]
): Promise<ResultGroup[]> => {
  const memberReads = new Map<string, MemberRead>();
  const readHomeserverState = homeserverStateReader(command);
  const readMember = (roomId: string, userId: string): MemberRead => {
    const key = JSON.stringify([roomId, userId]);
    const existing = memberReads.get(key);
    if (existing) return existing;
    const read = {
      stored: command('room.getState', { roomId, type: StateEvent.RoomMember, stateKey: userId })
        .then(([event]) => memberContent(event as MemberEvent | undefined))
        .catch(() => undefined),
    };
    memberReads.set(key, read);
    return read;
  };

  return Promise.all(
    groups.map(async (group): Promise<ResultGroup> => {
      const knownNames = new Set<string>();
      const senders = new Map<string, SearchEvent>();
      group.items.forEach((item) => {
        if (!senders.has(item.event.sender)) senders.set(item.event.sender, item.event);
        Object.entries(item.context.profile_info).forEach(([userId, profile]) => {
          if (profile?.displayname) knownNames.add(userId);
        });
      });
      const named = (item: ResultItem) => [item.event.sender, ...mentionedUsers(item.event)];
      const wanted = new Set([
        ...senders.keys(),
        ...group.items
          .flatMap((item) => mentionedUsers(item.event))
          .filter((id) => !knownNames.has(id)),
      ]);
      const found = new Map<string, SearchProfile>();
      await Promise.all(
        [...wanted].map(async (userId) => {
          const sender = senders.get(userId);
          const member = readMember(group.roomId, userId);
          const stored = await member.stored;
          if (sender && !stored) {
            member.fetched ??= readHomeserverState(
              group.roomId,
              StateEvent.RoomMember,
              userId
            ).catch(() => undefined);
          }
          const content = stored ?? (sender ? await member.fetched : undefined);
          let historical: MemberContent | undefined;
          if (sender && departed(content) && (!content?.avatar_url || !content.displayname)) {
            member.historical ??= readHistoricalMember(
              command,
              group.roomId,
              sender.event_id,
              userId
            );
            historical = await member.historical;
          }
          const displayname = content?.displayname || historical?.displayname;
          const avatarUrl = content?.avatar_url || historical?.avatar_url;
          const profile: SearchProfile = {};
          if (typeof displayname === 'string' && displayname) {
            profile.displayname = displayname;
          }
          if (sender && typeof avatarUrl === 'string' && avatarUrl) {
            profile.avatar_url = avatarUrl;
          }
          if (sender || profile.displayname) found.set(userId, profile);
        })
      );
      if (found.size === 0) return group;
      return {
        ...group,
        items: group.items.map((item) => {
          const profiles = { ...item.context.profile_info };
          new Set([...Object.keys(profiles), ...named(item)]).forEach((userId) => {
            const profile = found.get(userId);
            if (profile) profiles[userId] = profile;
          });
          return { ...item, context: { ...item.context, profile_info: profiles } };
        }),
      };
    })
  );
};
