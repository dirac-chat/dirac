import { useCallback, useMemo, useRef, useState } from 'react';
import { useAccount, useStreamValue } from '../../backend/hooks';
import { AccountDataEvent } from '../../types/matrix/accountData';
import { useSpaces } from '../state/hooks/roomSelectors';
import { allRoomsAtom } from '../state/room-list/roomList';
import type { Rooms } from '../state/rooms';
import { useRailKnown } from './useListsKnown';
import { useRooms } from './useRooms';

/** Spaces kept together on the rail. */
export type ISidebarFolder = { id: string; name?: string; content: string[] };

/** What stands on the rail for an account: spaces, by their ID, and folders. */
export type SidebarItems = Array<string | ISidebarFolder>;

/**
 * The account's arrangement of its spaces, `in.cinny.spaces`. Other apps write
 * it too, so nothing in it is certain to be what this says.
 */
export type InCinnySpacesContent = {
  sidebar?: SidebarItems;
  /** Where older versions kept the spaces. */
  shortcut?: string[];
};

const entriesOf = (content: InCinnySpacesContent | undefined): unknown[] =>
  [content?.sidebar, content?.shortcut].find(Array.isArray) ?? [];

const asFolder = (entry: unknown): ISidebarFolder | undefined => {
  const { id, name, content } = (entry ?? {}) as Record<string, unknown>;
  if (typeof id !== 'string' || !Array.isArray(content)) return undefined;
  return {
    id,
    name: typeof name === 'string' ? name : undefined,
    content: content.filter((space) => typeof space === 'string'),
  };
};

/** By ID: the rooms come in no order of their own, and would change places each time. */
const inOrder = (spaceIds: string[]): string[] => [...spaceIds].sort();

/** Of `orphanSpaces`, those in no other space, the ones the arrangement does not name. */
export const looseSpaces = (
  orphanSpaces: string[],
  content: InCinnySpacesContent | undefined
): string[] => {
  const named = new Set(
    entriesOf(content).flatMap((entry) =>
      typeof entry === 'string' ? [entry] : asFolder(entry)?.content ?? []
    )
  );
  return inOrder(orphanSpaces).filter((spaceId) => !named.has(spaceId));
};

/**
 * The spaces and folders of an arrangement, each once and only those the
 * account is in, and after them the loose ones.
 */
export const parseSidebarItems = (
  rooms: Rooms,
  orphanSpaces: string[],
  content: InCinnySpacesContent | undefined
): SidebarItems => {
  const listed = new Set<string>();
  const isNew = (id: string) => !listed.has(id) && !!listed.add(id);
  const shows = (spaceId: string) => {
    const room = rooms.get(spaceId);
    return !!room?.isSpace && room.membership === 'joined' && isNew(spaceId);
  };
  const items = entriesOf(content).flatMap((entry): SidebarItems => {
    if (typeof entry === 'string') return shows(entry) ? [entry] : [];
    const folder = asFolder(entry);
    if (!folder || !isNew(folder.id)) return [];
    const spaces = folder.content.filter(shows);
    return spaces.length > 0 ? [{ ...folder, content: spaces }] : [];
  });
  return [...items, ...inOrder(orphanSpaces).filter(shows)];
};

/** The items without a space or a folder. A folder goes with its last space. */
export const sidebarItemWithout = (items: SidebarItems, id: string): SidebarItems =>
  items.flatMap((item): SidebarItems => {
    if (typeof item === 'string') return item === id ? [] : [item];
    if (item.id === id) return [];
    if (!item.content.includes(id)) return [item];
    const content = item.content.filter((spaceId) => spaceId !== id);
    return content.length > 0 ? [{ ...item, content }] : [];
  });

const useArrangement = (account: string) =>
  (useStreamValue('accountData', { type: AccountDataEvent.CinnySpaces }, account) ?? undefined) as
    | InCinnySpacesContent
    | undefined;

/** An account's arrangement, and whether it is known where its spaces stand by it. */
export const useSpacesArrangement = (account: string) => {
  const content = useArrangement(account);
  const answered = useRailKnown(account);
  // Known once, it is not taken back while it is read again.
  const knownOf = useRef<string>(undefined);
  if (answered) knownOf.current = account;
  return { content, known: knownOf.current === account };
};

/**
 * What stands on the open account's rail. The second is for a change that is
 * on its way: it shows at once, until the arrangement is another.
 */
export const useSidebarItems = (
  orphanSpaces: string[]
): [items: SidebarItems, showItems: (items: SidebarItems) => void] => {
  const rooms = useRooms();
  const content = useArrangement(useAccount());
  const [ahead, setAhead] = useState<{ of: typeof content; items: SidebarItems }>();
  const showItems = useCallback(
    (items: SidebarItems) => setAhead({ of: content, items }),
    [content]
  );
  const shown = ahead && ahead.of === content ? { sidebar: ahead.items } : content;
  // Joined and left, a space within another comes and goes too.
  const joined = useSpaces(rooms, allRoomsAtom);
  const items = useMemo(
    () => parseSidebarItems(rooms, orphanSpaces, shown),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rooms, joined, orphanSpaces, content, ahead]
  );
  return [items, showItems];
};
