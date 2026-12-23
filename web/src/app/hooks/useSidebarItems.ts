import { Dispatch, SetStateAction, useEffect, useState } from 'react';
import { AccountDataEvent } from '../../types/matrix/accountData';
import { useAccountDataContent, useRooms } from './useRooms';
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
 * The spaces and folders of the sidebar. The setter shows a new arrangement
 * at once, before the account data that stores it has come back.
 */
export const useSidebarItems = (
  orphanSpaces: string[]
): [SidebarItems, Dispatch<SetStateAction<SidebarItems>>] => {
  const rooms = useRooms();
  const content = useAccountDataContent<InCinnySpacesContent>(AccountDataEvent.CinnySpaces);

  const [sidebarItems, setSidebarItems] = useState(() =>
    parseSidebarItems(rooms, orphanSpaces, content)
  );

  useEffect(() => {
    setSidebarItems(parseSidebarItems(rooms, orphanSpaces, content));
  }, [rooms, orphanSpaces, content]);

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

/** The account data content that stores a sidebar arrangement. */
export const sidebarContent = (
  current: InCinnySpacesContent | undefined,
  items: SidebarItems
): InCinnySpacesContent => ({
  ...(current ?? {}),
  sidebar: items,
});
