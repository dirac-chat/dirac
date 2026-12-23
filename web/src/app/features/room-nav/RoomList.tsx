import React, { ReactNode, useCallback, useMemo, useRef, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { useVirtualizer } from '@tanstack/react-virtual';
import { toRem } from 'folds';
import { NavCategory, NavCategoryHeader } from '../../components/nav';
import { HEADING_HEIGHT, ROW_HEIGHT, SECTION_GAP } from '../../components/nav/styles.css';
import { PageNavContent } from '../../components/page';
import { VirtualTile, withHeldRows } from '../../components/virtualizer';
import { useRoomThreadNavigation } from '../../hooks/router/useRoomThreadNavigation';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { useSelectedThread } from '../../hooks/router/useSelectedThread';
import { useListOrigins } from '../../hooks/useListOrigins';
import {
  getRoomNotificationMode,
  useRoomsNotificationPreferencesContext,
} from '../../hooks/useRoomsNotificationPreferences';
import { useRooms } from '../../hooks/useRooms';
import { navCategoryId } from '../../state/closedNavCategories';
import { useClosedNavCategoriesAtom } from '../../state/hooks/closedNavCategories';
import { mDirectAtom } from '../../state/mDirectList';
import { compareRoomsEqual } from '../../state/room-list/utils';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import { byActivity, isChatRoom } from '../../state/rooms';
import { PinnedRoomsCategory } from './PinnedRoomsCategory';
import { RoomNavCategoryButton } from './RoomNavCategoryButton';
import { RoomNavItem } from './RoomNavItem';
import { RoomThreadsCategory } from './RoomThreadsCategory';
import * as css from './RoomList.css';

export type RoomListSection = {
  /** Under which it is kept whether it is closed (`navCategoryId`). */
  id: string;
  name: string;
  /** All its rooms, in the order they have while it is open. */
  roomIds: string[];
  /** What stands at the right of its heading. */
  action?: ReactNode;
};

/** The headings and rows of all sections as one line, which is drawn only near the view. */
type Line = { key: string; size: number; section: number; roomId?: string; index: number };

const linesOf = (sections: readonly RoomListSection[]): Line[] =>
  sections.flatMap(({ id, roomIds }, section) => [
    { key: id, size: HEADING_HEIGHT + (section > 0 ? SECTION_GAP : 0), section, index: -1 },
    ...roomIds.map((roomId, index) => ({
      key: `${id} ${roomId}`,
      size: ROW_HEIGHT,
      section,
      roomId,
      index,
    })),
  ]);

/** The size of the page's text, which the rows go by, as a share of the usual one. */
const textScale = (): number =>
  parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 || 1;

type RoomListProps = {
  'data-testid': string;
  /** What the list is of, for its own sections: `home`, or a space's ID. */
  listId: string;
  /** The pages above the rooms. */
  children: ReactNode;
  pinnedRoomIds: string[];
  sections: RoomListSection[];
  linkPathOf: (roomId: string) => string;
};
/**
 * The rooms of Home or of a space in their sections, between the list's pages
 * and the threads of the room that is open. A closed section keeps the open
 * room and those with something unread, the one active last first.
 */
export function RoomList({
  'data-testid': testId,
  listId,
  children,
  pinnedRoomIds,
  sections,
  linkPathOf,
}: RoomListProps) {
  const rooms = useRooms();
  const directs = useAtomValue(mDirectAtom);
  const roomToUnread = useAtomValue(roomToUnreadAtom);
  const preferences = useRoomsNotificationPreferencesContext();
  const [closed, setClosed] = useAtom(useClosedNavCategoriesAtom());
  const selectedRoomId = useSelectedRoom();
  const selectedThreadId = useSelectedThread();
  const { openThread } = useRoomThreadNavigation();

  const toggle = (categoryId: string) =>
    setClosed({ type: closed.has(categoryId) ? 'DELETE' : 'PUT', categoryId });
  const staysInSight = (roomId: string) => {
    const unread = roomToUnread.get(roomId);
    return roomId === selectedRoomId || (!!unread && !unread.local);
  };

  const shown = sections.map((section) =>
    closed.has(section.id)
      ? { ...section, roomIds: section.roomIds.filter(staysInSight).sort(byActivity(rooms)) }
      : section
  );

  const scrollRef = useRef<HTMLDivElement>(null);
  const sectionsRef = useRef<HTMLDivElement>(null);
  const [origin] = useListOrigins(scrollRef, [sectionsRef]);
  const [scale] = useState(textScale);
  const lines = linesOf(shown);
  // A new function only for other lines: the virtualizer lays them out anew for it.
  const keysRef = useRef<string[]>([]);
  const keysNow = lines.map(({ key }) => key);
  if (!compareRoomsEqual(keysRef.current, keysNow)) keysRef.current = keysNow;
  const keys = keysRef.current;
  const keyAt = useCallback((index: number) => keys[index], [keys]);
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: keyAt,
    estimateSize: (index) => lines[index].size * scale,
    scrollMargin: origin,
    overscan: 8,
    rangeExtractor: useMemo(() => withHeldRows(sectionsRef, keyAt), [keyAt]),
  });
  const drawn = virtualizer.getVirtualItems();

  const pinnedId = navCategoryId(listId, 'pinned');
  const threadsId = navCategoryId(listId, 'threads');
  const pinnedClosed = closed.has(pinnedId);
  const isDirect = useCallback((roomId: string) => directs.has(roomId), [directs]);
  const modeOf = (roomId: string) => getRoomNotificationMode(preferences, roomId);
  const selectedRoom = rooms.get(selectedRoomId ?? '');
  const inRoom = isChatRoom(selectedRoom) && selectedRoom?.membership === 'joined';

  return (
    <PageNavContent scrollRef={scrollRef} data-testid={testId}>
      <div className={css.Sections}>
        <div>{children}</div>
        <PinnedRoomsCategory
          roomIds={pinnedRoomIds}
          visibleRoomIds={pinnedClosed ? pinnedRoomIds.filter(staysInSight) : pinnedRoomIds}
          selectedRoomId={selectedRoomId}
          categoryId={pinnedId}
          closed={pinnedClosed}
          onCategoryClick={() => toggle(pinnedId)}
          scrollRef={scrollRef}
          getLinkPath={linkPathOf}
          getNotificationMode={modeOf}
          showAvatar={isDirect}
          direct={isDirect}
        />
        {shown.length > 0 && (
          <div ref={sectionsRef} className={css.Sections}>
            {shown.map((section, at) => (
              <NavCategory key={section.id}>
                <NavCategoryHeader>
                  <RoomNavCategoryButton
                    closed={closed.has(section.id)}
                    data-category-id={section.id}
                    onClick={() => toggle(section.id)}
                  >
                    {section.name}
                  </RoomNavCategoryButton>
                  {section.action}
                </NavCategoryHeader>
                <div
                  className={css.Rows}
                  style={{ height: toRem(ROW_HEIGHT * section.roomIds.length) }}
                >
                  {drawn.map((virtualItem) => {
                    const line = lines[virtualItem.index];
                    if (line?.section !== at || !line.roomId) return null;
                    return (
                      <VirtualTile
                        key={virtualItem.key}
                        virtualItem={virtualItem}
                        style={{ top: toRem(ROW_HEIGHT * line.index) }}
                      >
                        <RoomNavItem
                          roomId={line.roomId}
                          selected={line.roomId === selectedRoomId}
                          linkPath={linkPathOf(line.roomId)}
                          notificationMode={modeOf(line.roomId)}
                          showAvatar={isDirect(line.roomId)}
                          direct={isDirect(line.roomId)}
                        />
                      </VirtualTile>
                    );
                  })}
                </div>
              </NavCategory>
            ))}
          </div>
        )}
        <RoomThreadsCategory
          roomId={inRoom ? selectedRoomId : undefined}
          selectedThreadId={selectedThreadId}
          categoryId={threadsId}
          closed={closed.has(threadsId)}
          onCategoryClick={() => toggle(threadsId)}
          onThreadClick={openThread}
        />
      </div>
    </PageNavContent>
  );
}
