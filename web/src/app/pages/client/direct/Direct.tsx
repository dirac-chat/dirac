import React, { MouseEventHandler, forwardRef, useMemo, useRef, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { Box, Button, Icon, IconButton, Icons, Menu, RectCords, Text, config, toRem } from 'folds';
import { useNavigate } from 'react-router-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import { FocusTrap } from 'focus-trap-react';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { useRooms } from '../../../hooks/useRooms';
import { MarkAsReadMenuItem } from '../../../components/MarkAsReadMenuItem';
import { aliasOrRoomId, byActivity } from '../../../state/rooms';
import {
  NavCategory,
  NavCategoryHeader,
  NavEmptyCenter,
  NavEmptyLayout,
} from '../../../components/nav';
import { getDirectCreatePath, getDirectRoomPath } from '../../pathUtils';
import { useDirectCreateSelected } from '../../../hooks/router/useDirectSelected';
import { useSelectedRoom } from '../../../hooks/router/useSelectedRoom';
import { useSelectedThread } from '../../../hooks/router/useSelectedThread';
import { useRoomThreadNavigation } from '../../../hooks/router/useRoomThreadNavigation';
import { VirtualTile } from '../../../components/virtualizer';
import {
  ActionNavItem,
  PinnedRoomsCategory,
  RoomNavCategoryButton,
  RoomNavItem,
  RoomThreadsCategory,
} from '../../../features/room-nav';
import { makeNavCategoryId } from '../../../state/closedNavCategories';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { useCategoryHandler } from '../../../hooks/useCategoryHandler';
import { useNavToActivePathMapper } from '../../../hooks/useNavToActivePathMapper';
import { useDirectRooms } from './useDirectRooms';
import { PageNav, PageNavContent, PageNavHeader } from '../../../components/page';
import { useClosedNavCategoriesAtom } from '../../../state/hooks/closedNavCategories';
import { useRoomsUnread } from '../../../state/hooks/unread';
import { stopPropagation } from '../../../utils/keyboard';
import {
  getRoomNotificationMode,
  shouldShowRoomWhenSectionCollapsed,
  shouldHideRoomActivityOutsideRoom,
  useRoomsNotificationPreferencesContext,
} from '../../../hooks/useRoomsNotificationPreferences';
import { usePinnedRoomIds, usePinnedRooms } from '../../../hooks/usePinnedRooms';
import { PopOut } from '../../../components/popout';

type DirectMenuProps = {
  requestClose: () => void;
};
const DirectMenu = forwardRef<HTMLDivElement, DirectMenuProps>(({ requestClose }, ref) => {
  const orphanRooms = useDirectRooms();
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

function DirectHeader() {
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
              Direct Messages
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
            <DirectMenu requestClose={() => setMenuAnchor(undefined)} />
          </FocusTrap>
        }
      />
    </>
  );
}

function DirectEmpty() {
  const navigate = useNavigate();

  return (
    <NavEmptyCenter>
      <NavEmptyLayout
        icon={<Icon size="600" src={Icons.Mention} />}
        title={
          <Text size="H5" align="Center">
            No Direct Messages
          </Text>
        }
        content={
          <Text size="T300" align="Center">
            You do not have any direct messages yet.
          </Text>
        }
        options={
          <Button variant="Secondary" size="300" onClick={() => navigate(getDirectCreatePath())}>
            <Text size="B300" truncate>
              Direct Message
            </Text>
          </Button>
        }
      />
    </NavEmptyCenter>
  );
}

const DEFAULT_CATEGORY_ID = makeNavCategoryId('direct', 'direct');
const PINNED_CATEGORY_ID = makeNavCategoryId('direct', 'pinned');
const MUTED_CATEGORY_ID = makeNavCategoryId('direct', 'muted');
const THREAD_CATEGORY_ID = makeNavCategoryId('direct', 'threads');
export function Direct() {
  const roomLookup = useRooms();
  const navigate = useNavigate();
  const createDirectSelected = useDirectCreateSelected();
  useNavToActivePathMapper('direct');
  const scrollRef = useRef<HTMLDivElement>(null);
  const directs = useDirectRooms();
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  const roomToUnread = useAtomValue(roomToUnreadAtom);

  const pinnedRoomIds = usePinnedRoomIds();
  const pinnedRooms = usePinnedRooms();

  const selectedRoomId = useSelectedRoom();
  const selectedThreadId = useSelectedThread();
  const noRoomToDisplay = directs.length === 0;
  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());

  const orderedDirects = useMemo(() => {
    const items = Array.from(directs).sort(byActivity(roomLookup));
    return items;
  }, [roomLookup, directs]);

  const [sortedDirects, mutedDirects] = useMemo(
    () =>
      orderedDirects.reduce<[string[], string[]]>(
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
      orderedDirects,
      notificationPreferences,
      pinnedRooms,
      closedCategories,
      roomToUnread,
      selectedRoomId,
    ]
  );

  const sortedPinnedDirects = useMemo(
    () => pinnedRoomIds.filter((roomId) => directs.includes(roomId)),
    [pinnedRoomIds, directs]
  );

  const visiblePinnedDirects = useMemo(() => {
    if (closedCategories.has(PINNED_CATEGORY_ID)) {
      return sortedPinnedDirects.filter((roomId) => roomId === selectedRoomId);
    }
    return sortedPinnedDirects;
  }, [closedCategories, sortedPinnedDirects, selectedRoomId]);

  const visibleMutedDirects = useMemo(() => {
    if (closedCategories.has(MUTED_CATEGORY_ID)) {
      return mutedDirects.filter((roomId) => roomId === selectedRoomId);
    }
    return mutedDirects;
  }, [closedCategories, mutedDirects, selectedRoomId]);

  const directVirtualizer = useVirtualizer({
    count: sortedDirects.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 38,
    overscan: 10,
  });
  const mutedVirtualizer = useVirtualizer({
    count: visibleMutedDirects.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 38,
    overscan: 10,
  });

  const handleCategoryClick = useCategoryHandler(setClosedCategories, (categoryId) =>
    closedCategories.has(categoryId)
  );
  const { openThread } = useRoomThreadNavigation();
  const threadRoomId =
    selectedRoomId && directs.includes(selectedRoomId) ? selectedRoomId : undefined;

  return (
    <PageNav>
      <DirectHeader />
      {noRoomToDisplay ? (
        <DirectEmpty />
      ) : (
        <PageNavContent scrollRef={scrollRef}>
          <Box direction="Column" gap="300">
            <NavCategory>
              <ActionNavItem
                label="Create Chat"
                icon={Icons.Plus}
                selected={createDirectSelected}
                onClick={() => navigate(getDirectCreatePath())}
              />
            </NavCategory>
            <PinnedRoomsCategory
              allPinnedRoomIds={pinnedRoomIds}
              roomIds={sortedPinnedDirects}
              visibleRoomIds={visiblePinnedDirects}
              selectedRoomId={selectedRoomId ?? undefined}
              categoryId={PINNED_CATEGORY_ID}
              closed={closedCategories.has(PINNED_CATEGORY_ID)}
              onCategoryClick={handleCategoryClick}
              scrollRef={scrollRef}
              getLinkPath={(roomId) => getDirectRoomPath(aliasOrRoomId(roomLookup, roomId))}
              getNotificationMode={(roomId) =>
                getRoomNotificationMode(notificationPreferences, roomId)
              }
              showAvatar={() => true}
              direct={() => true}
            />
            <NavCategory>
              <NavCategoryHeader>
                <RoomNavCategoryButton
                  closed={closedCategories.has(DEFAULT_CATEGORY_ID)}
                  data-category-id={DEFAULT_CATEGORY_ID}
                  onClick={handleCategoryClick}
                >
                  Chats
                </RoomNavCategoryButton>
              </NavCategoryHeader>
              <div
                style={{
                  position: 'relative',
                  height: directVirtualizer.getTotalSize(),
                }}
              >
                {directVirtualizer.getVirtualItems().map((vItem) => {
                  const roomId = sortedDirects[vItem.index];
                  const selected = selectedRoomId === roomId;

                  return (
                    <VirtualTile
                      virtualItem={vItem}
                      key={vItem.index}
                      ref={directVirtualizer.measureElement}
                    >
                      <RoomNavItem
                        roomId={roomId}
                        selected={selected}
                        showAvatar
                        direct
                        linkPath={getDirectRoomPath(aliasOrRoomId(roomLookup, roomId))}
                        notificationMode={getRoomNotificationMode(notificationPreferences, roomId)}
                      />
                    </VirtualTile>
                  );
                })}
              </div>
            </NavCategory>
            {mutedDirects.length > 0 && (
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
                    const roomId = visibleMutedDirects[vItem.index];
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
                          showAvatar
                          direct
                          linkPath={getDirectRoomPath(aliasOrRoomId(roomLookup, roomId))}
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
