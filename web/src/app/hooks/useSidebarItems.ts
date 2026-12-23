import { Dispatch, SetStateAction, useEffect, useState } from 'react';
import { AccountDataEvent } from '../../types/matrix/accountData';
import { useAccount, useStreamStatus, useStreamValue } from '../../backend/hooks';
import { useRooms } from './useRooms';
import { Rooms } from '../state/rooms';

export type ISidebarFolder = {
  name?: string;
  id: string;
  content: string[];
};
export type TSidebarItem = string | ISidebarFolder;
export type SidebarItems = Array<TSidebarItem>;

export type InCinnySpacesContent = {
  shortcut?: string[];
  sidebar?: SidebarItems;
};

/** The sidebar as the account data describes it, limited to joined spaces. */
export const parseSidebarItems = (
  rooms: Rooms,
  orphanSpaces: string[],
  content?: InCinnySpacesContent
) => {
  // Any app of the account may have written it, so nothing about it is certain.
  const stored: unknown = content?.sidebar ?? content?.shortcut;
  const sidebar: (TSidebarItem | null)[] = Array.isArray(stored) ? stored : [];
  const orphans = new Set(orphanSpaces);

  const items: SidebarItems = [];

  const safeToAdd = (spaceId: string): boolean => {
    if (typeof spaceId !== 'string') return false;
    const space = rooms.get(spaceId);
    return space?.membership === 'joined' && space.isSpace;
  };

  sidebar.forEach((item) => {
    if (typeof item === 'string') {
      if (safeToAdd(item) && !items.includes(item)) {
        orphans.delete(item);
        items.push(item);
      }
      return;
    }
    if (
      item !== null &&
      typeof item === 'object' &&
      typeof item.id === 'string' &&
      Array.isArray(item.content) &&
      !items.find((i) => (typeof i === 'string' ? false : i.id === item.id))
    ) {
      const safeContent = item.content.filter(safeToAdd);
      safeContent.forEach((i) => orphans.delete(i));
      items.push({
        ...item,
        name: typeof item.name === 'string' ? item.name : undefined,
        content: Array.from(new Set(safeContent)),
      });
    }
  });

  // Those in no arrangement yet, in one order whatever they came in.
  items.push(...Array.from(orphans).sort());
  return items;
};

/**
 * An account's own arrangement of its spaces; `known` is false until the
 * backend said what it is, or that it cannot. The spaces are not shown before
 * that: they would stand in another order for a moment.
 */
export const useSpacesArrangement = (account: string | undefined) => {
  const params = { type: AccountDataEvent.CinnySpaces };
  const content = useStreamValue('accountData', params, account) as
    | InCinnySpacesContent
    | null
    | undefined;
  const known = useStreamStatus('accountData', params, account) !== 'loading';
  return { content: content ?? undefined, known };
};

/**
 * The spaces and folders of the sidebar. The setter shows a new arrangement
 * at once, before the account data that stores it has come back.
 */
export const useSidebarItems = (
  orphanSpaces: string[]
): [SidebarItems, Dispatch<SetStateAction<SidebarItems>>] => {
  const rooms = useRooms();
  const { content, known } = useSpacesArrangement(useAccount());

  const [sidebarItems, setSidebarItems] = useState(() =>
    known ? parseSidebarItems(rooms, orphanSpaces, content) : []
  );

  useEffect(() => {
    setSidebarItems(known ? parseSidebarItems(rooms, orphanSpaces, content) : []);
  }, [rooms, orphanSpaces, content, known]);

  return [sidebarItems, setSidebarItems];
};

export const sidebarItemWithout = (items: SidebarItems, roomId: string) => {
  const newItems: SidebarItems = items
    .map((item) => {
      if (typeof item === 'string') {
        if (item === roomId) return null;
        return item;
      }
      if (item.content.includes(roomId)) {
        const newContent = item.content.filter((id) => id !== roomId);
        if (newContent.length === 0) return null;
        return {
          ...item,
          content: newContent,
        };
      }
      return item;
    })
    .filter((item) => item !== null) as SidebarItems;

  return newItems;
};

/**
 * The spaces that show behind the arrangement without being in it. Moving
 * anything puts them in it too, so that they stay where they show.
 */
export const looseSpaces = (orphanSpaces: string[], content?: InCinnySpacesContent): string[] => {
  const stored: unknown = content?.sidebar ?? content?.shortcut;
  const known = new Set(
    (Array.isArray(stored) ? stored : []).flatMap((item) => item?.content ?? item)
  );
  return orphanSpaces.filter((spaceId) => !known.has(spaceId));
};
