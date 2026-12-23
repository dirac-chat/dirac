import { useCallback } from 'react';
import { useAtomValue } from 'jotai';
import { useArrangeSpaces } from '../../hooks/useArrangeSpaces';
import { useRooms } from '../../hooks/useRooms';
import { sidebarItemWithout, useSidebarItems } from '../../hooks/useSidebarItems';
import { useOrphanSpaces } from '../../state/hooks/roomSelectors';
import { allRoomsAtom } from '../../state/room-list/roomList';
import { roomToParentsAtom } from '../../state/room/roomToParents';

/**
 * Which spaces stand in the sidebar, and putting one there or taking it out.
 * A change shows at once; the backend keeps it until the account has it.
 */
export const useSidebarPlace = () => {
  const orphans = useOrphanSpaces(useRooms(), allRoomsAtom, useAtomValue(roomToParentsAtom));
  const arrange = useArrangeSpaces(orphans);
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
      // One in no other space always shows: behind the others.
      showItems(inside || orphans.includes(spaceId) ? [...without, spaceId] : without);
      const made = await arrange(spaceId, { t: inside ? 'on' : 'out' });
      if (made) return;
      showItems(items);
      throw new Error('The sidebar could not be changed. Try again.');
    },
    [arrange, items, orphans, showItems]
  );
  return { has, put };
};
