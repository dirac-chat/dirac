import type { RunCommand } from '../../../backend/hooks';
import { parseMatrixToUser } from '../../plugins/matrix-to';
import { StateEvent } from '../../../types/matrix/room';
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

type MemberContent = { displayname?: unknown };

/**
 * Adds to the results the names this device has stored for their senders and
 * the users they mention, where the results came without one: the homeserver
 * names only the senders, and the device's own index names nobody. Each name
 * is one read of the room's stored state, nothing is asked of the homeserver
 * and no member list is opened, so a page of results across many rooms costs
 * little; the page shows once the names are read, so no name replaces a user
 * ID on screen.
 */
export const withStoredProfiles = async (
  command: RunCommand,
  groups: ResultGroup[]
): Promise<ResultGroup[]> =>
  Promise.all(
    groups.map(async (group): Promise<ResultGroup> => {
      const known = new Set<string>();
      group.items.forEach((item) =>
        Object.keys(item.context.profile_info).forEach((userId) => known.add(userId))
      );
      const named = (item: ResultItem) => [item.event.sender, ...mentionedUsers(item.event)];
      const wanted = new Set(group.items.flatMap(named).filter((userId) => !known.has(userId)));
      const found = new Map<string, SearchProfile>();
      await Promise.all(
        [...wanted].map(async (userId) => {
          const [event] = await command('room.getState', {
            roomId: group.roomId,
            type: StateEvent.RoomMember,
            stateKey: userId,
          }).catch(() => []);
          const content = (event as { content?: MemberContent } | undefined)?.content;
          // The name only: where a result shows no picture today it keeps
          // showing none.
          if (typeof content?.displayname === 'string' && content.displayname) {
            found.set(userId, { displayname: content.displayname });
          }
        })
      );
      if (found.size === 0) return group;
      return {
        ...group,
        items: group.items.map((item) => {
          const profiles = { ...item.context.profile_info };
          named(item).forEach((userId) => {
            const profile = found.get(userId);
            if (profile && !profiles[userId]) profiles[userId] = profile;
          });
          return { ...item, context: { ...item.context, profile_info: profiles } };
        }),
      };
    })
  );
