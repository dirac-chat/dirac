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
 * Adds stored names for senders and mentions, and pictures for senders whose
 * results came without one. The local index carries no profiles. If lazy
 * sync has not brought a sender's member event, ask for that event alone.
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
      const known = new Map<string, SearchProfile>();
      group.items.forEach((item) => {
        Object.entries(item.context.profile_info).forEach(([userId, profile]) => {
          const previous = known.get(userId);
          known.set(userId, {
            displayname: profile.displayname || previous?.displayname,
            avatar_url: profile.avatar_url || previous?.avatar_url,
          });
        });
      });
      const named = (item: ResultItem) => [item.event.sender, ...mentionedUsers(item.event)];
      const wanted = new Set(group.items.flatMap(named).filter((userId) => !known.has(userId)));
      const senders = new Set(group.items.map((item) => item.event.sender));
      senders.forEach((userId) => {
        const profile = known.get(userId);
        if (!profile?.displayname || !profile.avatar_url) wanted.add(userId);
      });
      const found = new Map<string, SearchProfile>();
      await Promise.all(
        [...wanted].map(async (userId) => {
          const sender = senders.has(userId);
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
            const event = group.items.find((item) => item.event.sender === userId)?.event;
            if (event) {
              member.historical ??= readHistoricalMember(
                command,
                group.roomId,
                event.event_id,
                userId
              );
              historical = await member.historical;
            }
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
          if (profile.displayname || profile.avatar_url) found.set(userId, profile);
        })
      );
      if (found.size === 0) return group;
      return {
        ...group,
        items: group.items.map((item) => {
          const profiles = { ...item.context.profile_info };
          named(item).forEach((userId) => {
            const profile = found.get(userId);
            if (!profile) return;
            if (profile.displayname && !known.get(userId)?.displayname) {
              profiles[userId] = { ...profiles[userId], displayname: profile.displayname };
            }
            if (
              userId === item.event.sender &&
              profile.avatar_url &&
              !profiles[userId]?.avatar_url
            ) {
              profiles[userId] = {
                ...(profiles[userId] ?? known.get(userId)),
                avatar_url: profile.avatar_url,
              };
            }
          });
          return { ...item, context: { ...item.context, profile_info: profiles } };
        }),
      };
    })
  );
};
