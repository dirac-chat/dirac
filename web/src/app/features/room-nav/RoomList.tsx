import React, { ReactNode, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { useVirtualizer } from '@tanstack/react-virtual';
import { NavCategory, NavCategoryHeader } from '../../components/nav';
import { HEADING_HEIGHT, ROW_HEIGHT, SECTION_GAP } from '../../components/nav/styles.css';
import { PageNavContent } from '../../components/page';
import { VirtualTile, withHeldRows } from '../../components/virtualizer';
import { useRoomThreadNavigation } from '../../hooks/router/useRoomThreadNavigation';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { useSelectedThread } from '../../hooks/router/useSelectedThread';
import { useListOrigins } from '../../hooks/useListOrigins';
import { useLivekitSupport } from '../../hooks/useLivekitSupport';
import {
  getRoomNotificationMode,
  useRoomsNotificationPreferencesContext,
} from '../../hooks/useRoomsNotificationPreferences';
import { navCategoryId } from '../../state/closedNavCategories';
import { useClosedNavCategoriesAtom } from '../../state/hooks/closedNavCategories';
import { mDirectAtom } from '../../state/mDirectList';
import { useSetting } from '../../state/preferences';
import { compareRoomsEqual } from '../../state/room-list/utils';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import { PinnedRoomsCategory } from './PinnedRoomsCategory';
import { RoomNavCategoryButton } from './RoomNavCategoryButton';
import { RoomNavItem } from './RoomNavItem';
import { RoomThreadsCategory } from './RoomThreadsCategory';
import * as css from './RoomList.css';

export type RoomListSection = {
  /** Under which it is kept whether it is closed (`navCategoryId`). */
  id: string;
  name: string;
  /** All its rooms, in the order they are listed in. */
  roomIds: string[];
  /** What stands at the right of its heading. */
  action?: ReactNode;
  /** The rooms of a space below the one before: they stand a little further apart. */
  apart?: boolean;
  /** Its rooms tell of nothing: closed, it keeps the one that is open alone. */
  quiet?: boolean;
};

/** The headings and rows of all sections as one line, which is drawn only near the view. */
type Line = { key: string; size: number; section: number; roomId?: string; index: number };

const linesOf = (sections: readonly RoomListSection[]): Line[] =>
  sections.flatMap(({ id, roomIds, apart }, section) => {
    const gap = (section > 0 ? SECTION_GAP : 0) + (apart ? css.SPACE_GAP : 0);
    const heading = { key: id, size: HEADING_HEIGHT + gap, section, index: -1 };
    const rows = roomIds.map((roomId, index) => ({
      key: `${id} ${roomId}`,
      size: ROW_HEIGHT,
      section,
      roomId,
      index,
    }));
    return [heading, ...rows];
  });

/**
 * Asks whether the homeserver has calls while the list is there to choose from,
 * so that a room's call button knows it by the time the room is open.
 */
function CallsAhead() {
  useLivekitSupport();
  return null;
}

type RoomListProps = {
  'data-testid': string;
  /** What the list is of, for its own sections: `home`, or a space's ID. */
  listId: string;
  /** The pages above the rooms. */
  children: ReactNode;
  /** What stands under them in place of the rooms, in a list that has none. */
  empty?: ReactNode;
  pinnedRoomIds: string[];
  sections: RoomListSection[];
  linkPathOf: (roomId: string) => string;
  /** Whether the list shows the threads of the room, once it is open. */
  hasThreadsOf: (roomId: string) => boolean;
};
/**
 * The rooms of Home or of a space in their sections, between the list's pages
 * and the threads of the room that is open. A closed section keeps the open
 * room and those with something unread.
 */
export function RoomList({
  'data-testid': testId,
  listId,
  children,
  empty,
  pinnedRoomIds,
  sections,
  linkPathOf,
  hasThreadsOf,
}: RoomListProps) {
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
  const isOpen = (roomId: string) => roomId === selectedRoomId;

  const shown = empty
    ? []
    : sections.map((section) =>
        closed.has(section.id)
          ? { ...section, roomIds: section.roomIds.filter(section.quiet ? isOpen : staysInSight) }
          : section
      );

  const scrollRef = useRef<HTMLDivElement>(null);
  const sectionsRef = useRef<HTMLDivElement>(null);
  // Another list begins at its top, in the same place on the page.
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [listId]);
  const [origin] = useListOrigins(scrollRef, [sectionsRef]);
  // The rows are as large as the page's text, and each starts on a whole pixel.
  const [zoom] = useSetting('zoom');
  const sizeOf = (size: number) => Math.round((size * zoom) / 100);
  const rowHeight = sizeOf(ROW_HEIGHT);
  const lines = linesOf(shown);
  // A new function only for other lines, or other sizes of them: the
  // virtualizer lays them out anew for it.
  const keysRef = useRef<string[]>([]);
  const keysNow = [...lines.map(({ key }) => key), `${zoom}%`];
  if (!compareRoomsEqual(keysRef.current, keysNow)) keysRef.current = keysNow;
  const keys = keysRef.current;
  const keyAt = useCallback((index: number) => keys[index], [keys]);
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: keyAt,
    estimateSize: (index) => sizeOf(lines[index].size),
    scrollMargin: origin,
    overscan: 10,
    rangeExtractor: useMemo(() => withHeldRows(sectionsRef, keyAt), [keyAt]),
  });
  const drawn = virtualizer.getVirtualItems();

  const pinnedId = navCategoryId(listId, 'pinned');
  const threadsId = navCategoryId(listId, 'threads');
  const pinnedClosed = closed.has(pinnedId);
  const isDirect = useCallback((roomId: string) => directs.has(roomId), [directs]);
  const modeOf = (roomId: string) => getRoomNotificationMode(preferences, roomId);
  const threadsOf =
    selectedRoomId && !empty && hasThreadsOf(selectedRoomId) ? selectedRoomId : undefined;

  return (
    <PageNavContent scrollRef={scrollRef} data-testid={testId}>
      <div key={listId} className={css.Sections}>
        {children}
        {empty}
        <PinnedRoomsCategory
          roomIds={empty ? [] : pinnedRoomIds}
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
        {(pinnedRoomIds.length > 0 || lines.some(({ roomId }) => roomId)) && <CallsAhead />}
        {shown.length > 0 && (
          <div ref={sectionsRef} className={css.Sections}>
            {shown.map((section, at) => (
              <NavCategory key={section.id} className={section.apart ? css.Apart : ''}>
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
                <div className={css.Rows} style={{ height: rowHeight * section.roomIds.length }}>
                  {drawn.map((virtualItem) => {
                    const line = lines[virtualItem.index];
                    if (line?.section !== at || !line.roomId) return null;
                    return (
                      <VirtualTile
                        key={virtualItem.key}
                        virtualItem={virtualItem}
                        style={{ top: rowHeight * line.index }}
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
          roomId={threadsOf}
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
