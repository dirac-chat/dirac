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

type MemberContent = { displayname?: unknown; avatar_url?: unknown };
type MemberEvent = { content?: MemberContent };
type MemberRead = {
  stored: Promise<MemberContent | undefined>;
  fetched?: Promise<MemberContent | undefined>;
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
        .then(([event]) => (event as MemberEvent | undefined)?.content)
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
          known.set(userId, { ...profile, avatar_url: profile.avatar_url || previous?.avatar_url });
        });
      });
      const named = (item: ResultItem) => [item.event.sender, ...mentionedUsers(item.event)];
      const wanted = new Set(group.items.flatMap(named).filter((userId) => !known.has(userId)));
      const senders = new Set(group.items.map((item) => item.event.sender));
      senders.forEach((userId) => {
        if (!known.get(userId)?.avatar_url) wanted.add(userId);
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
          const profile: SearchProfile = {};
          if (typeof stored?.displayname === 'string' && stored.displayname) {
            profile.displayname = stored.displayname;
          }
          if (sender && typeof content?.avatar_url === 'string' && content.avatar_url) {
            profile.avatar_url = content.avatar_url;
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
            if (!known.has(userId) && !profiles[userId]) profiles[userId] = profile;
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
