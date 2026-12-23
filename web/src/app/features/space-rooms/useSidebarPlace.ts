import { useCallback } from 'react';
import { useAtomValue } from 'jotai';
import { AccountDataEvent } from '../../../types/matrix/accountData';
import { useCommand } from '../../../backend/hooks';
import { useAccountDataContent, useRooms } from '../../hooks/useRooms';
import {
  InCinnySpacesContent,
  sidebarContent,
  sidebarItemWithout,
  useSidebarItems,
} from '../../hooks/useSidebarItems';
import { useOrphanSpaces } from '../../state/hooks/roomSelectors';
import { allRoomsAtom } from '../../state/room-list/roomList';
import { roomToParentsAtom } from '../../state/room/roomToParents';

/**
 * Which spaces stand in the sidebar, and putting one there or taking it out.
 * A change shows at once and is stored in the account.
 */
export const useSidebarPlace = () => {
  const command = useCommand();
  const orphans = useOrphanSpaces(useRooms(), allRoomsAtom, useAtomValue(roomToParentsAtom));
  const content = useAccountDataContent<InCinnySpacesContent>(AccountDataEvent.CinnySpaces);
  const [items, showItems] = useSidebarItems(orphans);

  const has = useCallback(
    (spaceId: string) =>
      items.some((item) =>
        typeof item === 'string' ? item === spaceId : item.content.includes(spaceId)
      ),
    [items]
  );
  const put = useCallback(
    async (spaceId: string, inside: boolean) => {
      const without = sidebarItemWithout(items, spaceId);
      const next = inside ? [...without, spaceId] : without;
      showItems(next);
      try {
        await command('account.setData', {
          type: AccountDataEvent.CinnySpaces,
          content: sidebarContent(content, next),
        });
      } catch (error) {
        showItems(items);
        throw error;
      }
    },
    [command, content, items, showItems]
  );
  return { has, put };
};
