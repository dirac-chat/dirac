import React, { MouseEventHandler, forwardRef, useMemo, useRef, useState } from 'react';
import { Box, Button, Icon, IconButton, Icons, Menu, RectCords, Text, config, toRem } from 'folds';
import { useNavigate } from 'react-router-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useAtom, useAtomValue } from 'jotai';
import { FocusTrap } from 'focus-trap-react';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import {
  NavCategory,
  NavCategoryHeader,
  NavEmptyCenter,
  NavEmptyLayout,
} from '../../../components/nav';
import { getHomeCreatePath, getHomeRoomPath, getHomeSearchPath } from '../../pathUtils';
import {
  useHomeCreateSelected,
  useHomeSearchSelected,
} from '../../../hooks/router/useHomeSelected';
import { useSelectedRoom } from '../../../hooks/router/useSelectedRoom';
import { useSelectedThread } from '../../../hooks/router/useSelectedThread';
import { useRoomThreadNavigation } from '../../../hooks/router/useRoomThreadNavigation';
import { useHomeRooms } from './useHomeRooms';
import { useRooms } from '../../../hooks/useRooms';
import { MarkAsReadMenuItem } from '../../../components/MarkAsReadMenuItem';
import { aliasOrRoomId, byActivity, byName } from '../../../state/rooms';
import { VirtualTile } from '../../../components/virtualizer';
import {
  ActionNavItem,
  JoinAddressNavItem,
  PinnedRoomsCategory,
  RoomNavCategoryButton,
  RoomNavItem,
  RoomThreadsCategory,
  useJoinAddressPrompt,
} from '../../../features/room-nav';
import { makeNavCategoryId } from '../../../state/closedNavCategories';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { useCategoryHandler } from '../../../hooks/useCategoryHandler';
import { useNavToActivePathMapper } from '../../../hooks/useNavToActivePathMapper';
import { PageNav, PageNavHeader, PageNavContent } from '../../../components/page';
import { useRoomsUnread } from '../../../state/hooks/unread';
import { useClosedNavCategoriesAtom } from '../../../state/hooks/closedNavCategories';
import { stopPropagation } from '../../../utils/keyboard';
import {
  getRoomNotificationMode,
  shouldShowRoomWhenSectionCollapsed,
  shouldHideRoomActivityOutsideRoom,
  useRoomsNotificationPreferencesContext,
} from '../../../hooks/useRoomsNotificationPreferences';
import { usePinnedRoomIds, usePinnedRooms } from '../../../hooks/usePinnedRooms';
import { PopOut } from '../../../components/popout';

type HomeMenuProps = {
  requestClose: () => void;
};
const HomeMenu = forwardRef<HTMLDivElement, HomeMenuProps>(({ requestClose }, ref) => {
  const orphanRooms = useHomeRooms();
  const unread = useRoomsUnread(orphanRooms, roomToUnreadAtom);

  return (
    <Menu ref={ref} style={{ maxWidth: toRem(160), width: '100vw' }}>
      <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
        <MarkAsReadMenuItem
          roomIds={orphanRooms}
          requestClose={requestClose}
          size="300"
          radii="300"
          aria-disabled={!unread}
        />
      </Box>
    </Menu>
  );
});

function HomeHeader() {
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const cords = evt.currentTarget.getBoundingClientRect();
    setMenuAnchor((currentState) => {
      if (currentState) return undefined;
      return cords;
    });
  };

  return (
    <>
      <PageNavHeader>
        <Box alignItems="Center" grow="Yes" gap="300">
          <Box grow="Yes">
            <Text size="H4" truncate>
              Home
            </Text>
          </Box>
          <Box>
            <IconButton aria-pressed={!!menuAnchor} variant="Background" onClick={handleOpenMenu}>
              <Icon src={Icons.VerticalDots} size="200" />
            </IconButton>
          </Box>
        </Box>
      </PageNavHeader>
      <PopOut
        anchor={menuAnchor}
        position="Bottom"
        align="End"
        offset={6}
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              returnFocusOnDeactivate: false,
              onDeactivate: () => setMenuAnchor(undefined),
              clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
              allowOutsideClick: drawerAwareAllowOutsideClick,
              isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
              isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
              escapeDeactivates: stopPropagation,
            }}
          >
            <HomeMenu requestClose={() => setMenuAnchor(undefined)} />
          </FocusTrap>
        }
      />
    </>
  );
}

function HomeEmpty() {
  const navigate = useNavigate();
  const [openJoinPrompt, joinPrompt] = useJoinAddressPrompt(getHomeRoomPath);

  return (
    <NavEmptyCenter>
      <NavEmptyLayout
        icon={<Icon size="600" src={Icons.Hash} />}
        title={
          <Text size="H5" align="Center">
            No Rooms
          </Text>
        }
        content={
          <Text size="T300" align="Center">
            You do not have any rooms yet.
          </Text>
        }
        options={
          <>
            <Button onClick={() => navigate(getHomeCreatePath())} variant="Secondary" size="300">
              <Text size="B300" truncate>
                Create Room
              </Text>
            </Button>
            <Button onClick={openJoinPrompt} variant="Secondary" fill="Soft" size="300">
              <Text size="B300" truncate>
                Join with Address
              </Text>
            </Button>
          </>
        }
      />
      {joinPrompt}
    </NavEmptyCenter>
  );
}

const DEFAULT_CATEGORY_ID = makeNavCategoryId('home', 'room');
const PINNED_CATEGORY_ID = makeNavCategoryId('home', 'pinned');
const MUTED_CATEGORY_ID = makeNavCategoryId('home', 'muted');
const THREAD_CATEGORY_ID = makeNavCategoryId('home', 'threads');
export function Home() {
  const roomLookup = useRooms();
  const navigate = useNavigate();
  const createRoomSelected = useHomeCreateSelected();
  const searchSelected = useHomeSearchSelected();
  useNavToActivePathMapper('home');
  const scrollRef = useRef<HTMLDivElement>(null);
  const rooms = useHomeRooms();
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  const roomToUnread = useAtomValue(roomToUnreadAtom);

  const selectedRoomId = useSelectedRoom();
  const selectedThreadId = useSelectedThread();
  const pinnedRoomIds = usePinnedRoomIds();
  const pinnedRooms = usePinnedRooms();
  const noRoomToDisplay = rooms.length === 0;
  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());

  const orderedRooms = useMemo(() => {
    const items = Array.from(rooms).sort(
      closedCategories.has(DEFAULT_CATEGORY_ID) ? byActivity(roomLookup) : byName(roomLookup)
    );
    return items;
  }, [roomLookup, rooms, closedCategories]);

  const [sortedRooms, mutedRooms] = useMemo(
    () =>
      orderedRooms.reduce<[string[], string[]]>(
        (acc, roomId) => {
          if (pinnedRooms.has(roomId)) {
            return acc;
          }

          const mode = getRoomNotificationMode(notificationPreferences, roomId);
          if (shouldHideRoomActivityOutsideRoom(mode)) {
            acc[1].push(roomId);
          } else if (
            !closedCategories.has(DEFAULT_CATEGORY_ID) ||
            shouldShowRoomWhenSectionCollapsed(roomToUnread.get(roomId)) ||
            roomId === selectedRoomId
          ) {
            acc[0].push(roomId);
          }
          return acc;
        },
        [[], []]
      ),
    [
      orderedRooms,
      notificationPreferences,
      pinnedRooms,
      closedCategories,
      roomToUnread,
      selectedRoomId,
    ]
  );

  const sortedPinnedRooms = useMemo(
    () => pinnedRoomIds.filter((roomId) => rooms.includes(roomId)),
    [pinnedRoomIds, rooms]
  );

  const visiblePinnedRooms = useMemo(() => {
    if (closedCategories.has(PINNED_CATEGORY_ID)) {
      return sortedPinnedRooms.filter((roomId) => roomId === selectedRoomId);
    }
    return sortedPinnedRooms;
  }, [closedCategories, sortedPinnedRooms, selectedRoomId]);

  const visibleMutedRooms = useMemo(() => {
    if (closedCategories.has(MUTED_CATEGORY_ID)) {
      return mutedRooms.filter((roomId) => roomId === selectedRoomId);
    }
    return mutedRooms;
  }, [closedCategories, mutedRooms, selectedRoomId]);

  const roomVirtualizer = useVirtualizer({
    count: sortedRooms.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 38,
    overscan: 10,
  });
  const mutedVirtualizer = useVirtualizer({
    count: visibleMutedRooms.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 38,
    overscan: 10,
  });

  const handleCategoryClick = useCategoryHandler(setClosedCategories, (categoryId) =>
    closedCategories.has(categoryId)
  );
  const { openThread } = useRoomThreadNavigation();
  const threadRoomId =
    selectedRoomId && rooms.includes(selectedRoomId) ? selectedRoomId : undefined;

  return (
    <PageNav>
      <HomeHeader />
      {noRoomToDisplay ? (
        <HomeEmpty />
      ) : (
        <PageNavContent scrollRef={scrollRef}>
          <Box direction="Column" gap="300">
            <NavCategory>
              <ActionNavItem
                label="Create Room"
                icon={Icons.Plus}
                selected={createRoomSelected}
                onClick={() => navigate(getHomeCreatePath())}
              />
              <JoinAddressNavItem getPath={getHomeRoomPath} />
              <ActionNavItem
                label="Message Search"
                icon={Icons.Search}
                selected={searchSelected}
                onClick={() => navigate(getHomeSearchPath())}
              />
            </NavCategory>
            <PinnedRoomsCategory
              allPinnedRoomIds={pinnedRoomIds}
              roomIds={sortedPinnedRooms}
              visibleRoomIds={visiblePinnedRooms}
              selectedRoomId={selectedRoomId ?? undefined}
              categoryId={PINNED_CATEGORY_ID}
              closed={closedCategories.has(PINNED_CATEGORY_ID)}
              onCategoryClick={handleCategoryClick}
              scrollRef={scrollRef}
              getLinkPath={(roomId) => getHomeRoomPath(aliasOrRoomId(roomLookup, roomId))}
              getNotificationMode={(roomId) =>
                getRoomNotificationMode(notificationPreferences, roomId)
              }
            />
            <NavCategory>
              <NavCategoryHeader>
                <RoomNavCategoryButton
                  closed={closedCategories.has(DEFAULT_CATEGORY_ID)}
                  data-category-id={DEFAULT_CATEGORY_ID}
                  onClick={handleCategoryClick}
                >
                  Rooms
                </RoomNavCategoryButton>
              </NavCategoryHeader>
              <div
                style={{
                  position: 'relative',
                  height: roomVirtualizer.getTotalSize(),
                }}
              >
                {roomVirtualizer.getVirtualItems().map((vItem) => {
                  const roomId = sortedRooms[vItem.index];
                  const selected = selectedRoomId === roomId;

                  return (
                    <VirtualTile
                      virtualItem={vItem}
                      key={vItem.index}
                      ref={roomVirtualizer.measureElement}
                    >
                      <RoomNavItem
                        roomId={roomId}
                        selected={selected}
                        linkPath={getHomeRoomPath(aliasOrRoomId(roomLookup, roomId))}
                        notificationMode={getRoomNotificationMode(notificationPreferences, roomId)}
                      />
                    </VirtualTile>
                  );
                })}
              </div>
            </NavCategory>
            {mutedRooms.length > 0 && (
              <NavCategory>
                <NavCategoryHeader>
                  <RoomNavCategoryButton
                    closed={closedCategories.has(MUTED_CATEGORY_ID)}
                    data-category-id={MUTED_CATEGORY_ID}
                    onClick={handleCategoryClick}
                  >
                    Muted
                  </RoomNavCategoryButton>
                </NavCategoryHeader>
                <div
                  style={{
                    position: 'relative',
                    height: mutedVirtualizer.getTotalSize(),
                  }}
                >
                  {mutedVirtualizer.getVirtualItems().map((vItem) => {
                    const roomId = visibleMutedRooms[vItem.index];
                    const selected = selectedRoomId === roomId;

                    return (
                      <VirtualTile
                        virtualItem={vItem}
                        key={vItem.index}
                        ref={mutedVirtualizer.measureElement}
                      >
                        <RoomNavItem
                          roomId={roomId}
                          selected={selected}
                          linkPath={getHomeRoomPath(aliasOrRoomId(roomLookup, roomId))}
                          notificationMode={getRoomNotificationMode(
                            notificationPreferences,
                            roomId
                          )}
                        />
                      </VirtualTile>
                    );
                  })}
                </div>
              </NavCategory>
            )}
            <RoomThreadsCategory
              roomId={threadRoomId}
              selectedThreadId={selectedThreadId}
              categoryId={THREAD_CATEGORY_ID}
              closed={closedCategories.has(THREAD_CATEGORY_ID)}
              onCategoryClick={handleCategoryClick}
              onThreadClick={openThread}
            />
          </Box>
        </PageNavContent>
      )}
    </PageNav>
  );
}
