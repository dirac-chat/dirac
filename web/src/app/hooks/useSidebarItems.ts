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

/** What is stored, if it is a list. The older place counts only where the newer one is missing. */
const entriesOf = ({ sidebar, shortcut }: InCinnySpacesContent = {}): unknown[] =>
  [sidebar ?? shortcut].flatMap((stored: unknown) => (Array.isArray(stored) ? stored : []));

const asFolder = (entry: unknown): ISidebarFolder | undefined => {
  const { id, name, content } = (entry ?? {}) as Record<string, unknown>;
  if (typeof id !== 'string' || !Array.isArray(content)) return undefined;
  return {
    id,
    name: typeof name === 'string' ? name : undefined,
    content: content.filter((space) => typeof space === 'string'),
  };
};

const uniqueBy = <T>(all: T[], keyOf: (one: T) => string): T[] => {
  const keys = all.map(keyOf);
  return all.filter((_, index) => keys.indexOf(keys[index]) === index);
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
 * The spaces and folders of an arrangement, only those the account is in, and
 * after them the loose ones. A space can stand in a folder and beside it, but
 * in one place only once; a folder whose spaces were all left stays.
 */
export const parseSidebarItems = (
  rooms: Rooms,
  orphanSpaces: string[],
  content: InCinnySpacesContent | undefined
): SidebarItems => {
  const seen = new Set<string>();
  /** Those of the spaces that show, each once. */
  const shown = (spaceIds: string[]) =>
    [...new Set(spaceIds)].filter((spaceId) => {
      const room = rooms.get(spaceId);
      return !!room?.isSpace && room.membership === 'joined' && !!seen.add(spaceId);
    });
  const items = entriesOf(content).flatMap((entry): SidebarItems => {
    if (typeof entry === 'string') return shown([entry]);
    const folder = asFolder(entry);
    return folder ? [{ ...folder, content: shown(folder.content) }] : [];
  });
  const once = uniqueBy(items, (item) => (typeof item === 'string' ? item : `folder ${item.id}`));
  return [...once, ...inOrder(orphanSpaces).filter((spaceId) => !seen.has(spaceId))];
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
