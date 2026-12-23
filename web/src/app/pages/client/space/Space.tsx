import React, {
  MouseEventHandler,
  forwardRef,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAtom, useAtomValue } from 'jotai';
import {
  Avatar,
  Box,
  Button,
  Icon,
  IconButton,
  Icons,
  Line,
  Menu,
  MenuItem,
  RectCords,
  Spinner,
  Text,
  color,
  config,
  toRem,
} from 'folds';
import { useVirtualizer } from '@tanstack/react-virtual';
import { FocusTrap } from 'focus-trap-react';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { mDirectAtom } from '../../../state/mDirectList';
import {
  NavCategory,
  NavCategoryHeader,
  NavItem,
  NavItemContent,
  NavLink,
} from '../../../components/nav';
import { getSpaceLobbyPath, getSpaceRoomPath, getSpaceSearchPath } from '../../pathUtils';
import { isRoomAlias } from '../../../utils/matrix';
import { useSelectedRoom } from '../../../hooks/router/useSelectedRoom';
import { useSelectedThread } from '../../../hooks/router/useSelectedThread';
import { useRoomThreadNavigation } from '../../../hooks/router/useRoomThreadNavigation';
import {
  useSpaceLobbySelected,
  useSpaceSearchSelected,
} from '../../../hooks/router/useSelectedSpace';
import { VirtualTile, withHeldRows } from '../../../components/virtualizer';
import {
  PinnedRoomsCategory,
  RoomNavCategoryButton,
  RoomNavItem,
  RoomThreadsCategory,
} from '../../../features/room-nav';
import { makeNavCategoryId } from '../../../state/closedNavCategories';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { useCategoryHandler } from '../../../hooks/useCategoryHandler';
import { useNavToActivePathMapper } from '../../../hooks/useNavToActivePathMapper';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { FindRoomBar } from '../../../components/find-room-bar/FindRoomBar';
import { PageNav, PageNavContent, PageNavHeader } from '../../../components/page';
import { useRecursiveChildScope, useSpaceChildren } from '../../../state/hooks/roomSelectors';
import { roomToParentsAtom } from '../../../state/room/roomToParents';
import { useRoomsUnread } from '../../../state/hooks/unread';
import { UseStateProvider } from '../../../components/UseStateProvider';
import { LeaveSpacePrompt } from '../../../components/leave-space-prompt';
import { copyToClipboard } from '../../../utils/dom';
import { useClosedNavCategoriesAtom } from '../../../state/hooks/closedNavCategories';
import { stopPropagation } from '../../../utils/keyboard';
import { getMatrixToRoom } from '../../../plugins/matrix-to';
import {
  getRoomNotificationMode,
  shouldShowRoomWhenSectionCollapsed,
  shouldHideRoomActivityOutsideRoom,
  useRoomsNotificationPreferencesContext,
} from '../../../hooks/useRoomsNotificationPreferences';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { BreakWord } from '../../../styles/Text.css';
import { usePinnedRoomIds, usePinnedRooms } from '../../../hooks/usePinnedRooms';
import { PopOut } from '../../../components/popout';
import { useCommand } from '../../../../backend/hooks';
import { useListOrigins } from '../../../hooks/useListOrigins';
import { useRoomSummary, useRooms } from '../../../hooks/useRooms';
import { useOpenSpaceSettings } from '../../../state/hooks/spaceSettings';
import { MarkAsReadMenuItem } from '../../../components/MarkAsReadMenuItem';
import { useJoinedSpaceHierarchy, useSpaceId } from '../../../hooks/useSpaceRooms';
import { aliasOrRoomId } from '../../../state/rooms';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { useOwnPermissions, useRoomDetails } from '../../../hooks/useRoomDetails';
import { InviteUserPrompt } from '../../../components/invite-user-prompt';

type SpaceMenuProps = {
  spaceId: string;
  requestClose: () => void;
};
const SpaceMenu = forwardRef<HTMLDivElement, SpaceMenuProps>(({ spaceId, requestClose }, ref) => {
  const rooms = useRooms();
  const command = useCommand();
  const roomToParents = useAtomValue(roomToParentsAtom);
  const [developerTools] = useSetting(settingsAtom, 'developerTools');
  const permissions = useOwnPermissions(useRoomDetails(spaceId));
  const canInvite = permissions.action('invite');
  const { navigateRoom } = useRoomNavigate();
  const [invitePrompt, setInvitePrompt] = useState(false);

  const allChild = useSpaceChildren(
    allRoomsAtom,
    spaceId,
    useRecursiveChildScope(rooms, roomToParents)
  );
  const unread = useRoomsUnread(allChild, roomToUnreadAtom);

  const openSettings = useOpenSpaceSettings();
  const handleOpenSettings = () => {
    openSettings(spaceId);
    requestClose();
  };

  const handleCopyLink = async () => {
    const roomIdOrAlias = aliasOrRoomId(rooms, spaceId);
    // A link by room ID only works with servers to reach the space through.
    const viaServers = isRoomAlias(roomIdOrAlias)
      ? undefined
      : await command('room.via', { roomId: spaceId }).catch(() => undefined);
    copyToClipboard(getMatrixToRoom(roomIdOrAlias, viaServers));
    requestClose();
  };

  const handleInvite = () => {
    setInvitePrompt(true);
  };

  const handleOpenTimeline = () => {
    navigateRoom(spaceId);
    requestClose();
  };

  return (
    <Menu ref={ref} style={{ maxWidth: toRem(160), width: '100vw' }}>
      <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
        {invitePrompt && (
          <InviteUserPrompt roomId={spaceId} requestClose={() => setInvitePrompt(false)} />
        )}
        <MarkAsReadMenuItem
          roomIds={allChild}
          requestClose={requestClose}
          size="300"
          radii="300"
          disabled={!unread}
        />
      </Box>
      <Line variant="Surface" size="300" />
      <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
        <MenuItem
          onClick={handleInvite}
          variant="Primary"
          fill="None"
          size="300"
          after={<Icon size="100" src={Icons.UserPlus} />}
          radii="300"
          aria-pressed={invitePrompt}
          disabled={!canInvite}
        >
          <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
            Invite
          </Text>
        </MenuItem>
        <MenuItem
          onClick={handleCopyLink}
          size="300"
          after={<Icon size="100" src={Icons.Link} />}
          radii="300"
        >
          <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
            Copy Link
          </Text>
        </MenuItem>
        <MenuItem
          onClick={handleOpenSettings}
          size="300"
          after={<Icon size="100" src={Icons.Setting} />}
          radii="300"
        >
          <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
            Space Settings
          </Text>
        </MenuItem>
        {developerTools && (
          <MenuItem
            onClick={handleOpenTimeline}
            size="300"
            after={<Icon size="100" src={Icons.Terminal} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              Event Timeline
            </Text>
          </MenuItem>
        )}
      </Box>
      <Line variant="Surface" size="300" />
      <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
        <UseStateProvider initial={false}>
          {(promptLeave, setPromptLeave) => (
            <>
              <MenuItem
                onClick={() => setPromptLeave(true)}
                variant="Critical"
                fill="None"
                size="300"
                after={<Icon size="100" src={Icons.ArrowGoLeft} />}
                radii="300"
                aria-pressed={promptLeave}
              >
                <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                  Leave Space
                </Text>
              </MenuItem>
              {promptLeave && (
                <LeaveSpacePrompt
                  roomId={spaceId}
                  onDone={requestClose}
                  onCancel={() => setPromptLeave(false)}
                />
              )}
            </>
          )}
        </UseStateProvider>
      </Box>
    </Menu>
  );
});

function SpaceHeader() {
  const spaceId = useSpaceId();
  const space = useRoomSummary(spaceId);
  const [menu, setMenu] = useState<{ spaceId: string; anchor: RectCords }>();
  const menuAnchor = menu?.spaceId === spaceId ? menu.anchor : undefined;
  if (menu && !menuAnchor) setMenu(undefined);
  const closeMenu = () => setMenu(undefined);

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const cords = evt.currentTarget.getBoundingClientRect();
    setMenu(menuAnchor ? undefined : { spaceId, anchor: cords });
  };

  return (
    <>
      <PageNavHeader outlined={false}>
        <Box alignItems="Center" grow="Yes" gap="300">
          <Box grow="Yes" alignItems="Center" gap="100">
            <Text size="H4" truncate>
              {space?.name || spaceId}
            </Text>
            {space?.joinRule !== 'public' && <Icon src={Icons.Lock} size="50" />}
          </Box>
          <Box shrink="No">
            <IconButton
              aria-pressed={!!menuAnchor}
              aria-label="Space options"
              variant="Background"
              onClick={handleOpenMenu}
            >
              <Icon src={Icons.VerticalDots} size="200" />
            </IconButton>
          </Box>
        </Box>
      </PageNavHeader>
      <FindRoomBar />
      {menuAnchor && (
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
                onDeactivate: closeMenu,
                clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                allowOutsideClick: drawerAwareAllowOutsideClick,
                isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                escapeDeactivates: stopPropagation,
              }}
            >
              <SpaceMenu spaceId={spaceId} requestClose={closeMenu} />
            </FocusTrap>
          }
        />
      )}
    </>
  );
}

type SpaceTombstoneProps = { roomId: string; replacementRoomId: string };
export function SpaceTombstone({ roomId, replacementRoomId }: SpaceTombstoneProps) {
  const command = useCommand();
  const { navigateSpace } = useRoomNavigate();
  const replacement = useRoomSummary(replacementRoomId);

  const [joinState, handleJoin] = useAsyncCallback(
    useCallback(async () => {
      // The servers of the old space are the best guess for reaching the new one.
      const via = await command('room.via', { roomId }).catch(() => []);
      return command('room.join', { idOrAlias: replacementRoomId, via });
    }, [command, roomId, replacementRoomId])
  );
  const joined = replacement?.membership === 'joined' || joinState.status === AsyncStatus.Success;

  return (
    <Box
      style={{
        padding: config.space.S200,
        borderRadius: config.radii.R400,
        borderWidth: config.borderWidth.B300,
      }}
      className={ContainerColor({ variant: 'Surface' })}
      direction="Column"
      gap="300"
    >
      <Box direction="Column" grow="Yes" gap="100">
        <Text size="L400">Space Upgraded</Text>
        <Text size="T200">This space has been replaced and is no longer active.</Text>
        {joinState.status === AsyncStatus.Error && (
          <Text className={BreakWord} style={{ color: color.Critical.Main }} size="T200">
            {(joinState.error as Error | undefined)?.message ?? 'Failed to join replacement space!'}
          </Text>
        )}
      </Box>
      <Box direction="Column" shrink="No">
        {joined ? (
          <Button
            onClick={() => navigateSpace(replacementRoomId)}
            size="300"
            variant="Success"
            fill="Solid"
            radii="300"
          >
            <Text size="B300">Open New Space</Text>
          </Button>
        ) : (
          <Button
            onClick={handleJoin}
            size="300"
            variant="Primary"
            fill="Solid"
            radii="300"
            before={
              joinState.status === AsyncStatus.Loading && (
                <Spinner size="100" variant="Primary" fill="Solid" />
              )
            }
            disabled={joinState.status === AsyncStatus.Loading}
          >
            <Text size="B300">Join New Space</Text>
          </Button>
        )}
      </Box>
    </Box>
  );
}

export function Space() {
  const rooms = useRooms();
  const spaceId = useSpaceId();
  const space = useRoomSummary(spaceId);
  useNavToActivePathMapper(spaceId);
  const spaceIdOrAlias = aliasOrRoomId(rooms, spaceId);
  const scrollRef = useRef<HTMLDivElement>(null);
  const mDirects = useAtomValue(mDirectAtom);
  const roomToUnread = useAtomValue(roomToUnreadAtom);
  const notificationPreferences = useRoomsNotificationPreferencesContext();

  const selectedRoomId = useSelectedRoom();
  const selectedThreadId = useSelectedThread();
  const lobbySelected = useSpaceLobbySelected(spaceIdOrAlias);
  const searchSelected = useSpaceSearchSelected(spaceIdOrAlias);
  const pinnedRoomIds = usePinnedRoomIds();
  const pinnedRooms = usePinnedRooms();

  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());

  const sortByActivity = useCallback(
    (sId: string) => closedCategories.has(makeNavCategoryId(spaceId, sId)),
    [closedCategories, spaceId]
  );
  const allSpaceHierarchy = useJoinedSpaceHierarchy(
    spaceId,
    useCallback(() => false, []),
    sortByActivity
  );
  const visibleHierarchy = useJoinedSpaceHierarchy(
    spaceId,
    useCallback(
      (parentId, roomId) => {
        const mode = getRoomNotificationMode(notificationPreferences, roomId);
        if (shouldHideRoomActivityOutsideRoom(mode)) {
          return true;
        }
        if (!closedCategories.has(makeNavCategoryId(spaceId, parentId))) {
          return false;
        }
        const showRoom =
          shouldShowRoomWhenSectionCollapsed(roomToUnread.get(roomId)) || roomId === selectedRoomId;
        if (showRoom) return false;
        return true;
      },
      [spaceId, closedCategories, roomToUnread, selectedRoomId, notificationPreferences]
    ),
    sortByActivity
  );
  const pinnedCategoryId = makeNavCategoryId(spaceId, 'pinned');
  const spaceRoomIds = useMemo(() => {
    const roomIds = allSpaceHierarchy.reduce<string[]>((acc, item) => {
      if (item.space) return acc;
      acc.push(item.roomId);
      return acc;
    }, []);

    return new Set(roomIds);
  }, [allSpaceHierarchy]);
  const pinnedSpaceRooms = useMemo(
    () => pinnedRoomIds.filter((roomId) => spaceRoomIds.has(roomId)),
    [pinnedRoomIds, spaceRoomIds]
  );
  const visiblePinnedRooms = useMemo(() => {
    if (closedCategories.has(pinnedCategoryId)) {
      return pinnedSpaceRooms.filter((roomId) => roomId === selectedRoomId);
    }
    return pinnedSpaceRooms;
  }, [closedCategories, pinnedCategoryId, pinnedSpaceRooms, selectedRoomId]);
  const visibleUnpinnedHierarchy = useMemo(
    () => visibleHierarchy.filter((item) => item.space || !pinnedRooms.has(item.roomId)),
    [visibleHierarchy, pinnedRooms]
  );
  const mutedCategoryId = makeNavCategoryId(spaceId, 'muted');
  const mutedRooms = useMemo(() => {
    const roomIds = allSpaceHierarchy.reduce<string[]>((acc, item) => {
      if (item.space) return acc;
      if (pinnedRooms.has(item.roomId)) return acc;
      if (
        shouldHideRoomActivityOutsideRoom(
          getRoomNotificationMode(notificationPreferences, item.roomId)
        )
      ) {
        acc.push(item.roomId);
      }
      return acc;
    }, []);

    return Array.from(new Set(roomIds));
  }, [allSpaceHierarchy, notificationPreferences, pinnedRooms]);
  const visibleMutedRooms = useMemo(() => {
    if (closedCategories.has(mutedCategoryId)) {
      return mutedRooms.filter((roomId) => roomId === selectedRoomId);
    }
    return mutedRooms;
  }, [closedCategories, mutedCategoryId, mutedRooms, selectedRoomId]);

  const roomListRef = useRef<HTMLDivElement>(null);
  const mutedListRef = useRef<HTMLDivElement>(null);
  const [roomsOrigin, mutedOrigin] = useListOrigins(scrollRef, [roomListRef, mutedListRef]);
  // By room and section, a room being in several: a row that moves keeps its
  // focus and its menu, and none gets those of another.
  const keyAt = (index: number) => {
    const { parentId, roomId } = visibleUnpinnedHierarchy[index];
    return `${parentId ?? ''}|${roomId}`;
  };
  const mutedKeyAt = (index: number) => visibleMutedRooms[index];
  const virtualizer = useVirtualizer({
    count: visibleUnpinnedHierarchy.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 38,
    overscan: 10,
    scrollMargin: roomsOrigin,
    getItemKey: keyAt,
    rangeExtractor: withHeldRows(roomListRef, keyAt),
  });
  const mutedVirtualizer = useVirtualizer({
    count: visibleMutedRooms.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 38,
    overscan: 10,
    scrollMargin: mutedOrigin,
    getItemKey: mutedKeyAt,
    rangeExtractor: withHeldRows(mutedListRef, mutedKeyAt),
  });
  const tileTop = (start: number, origin: number) => ({ top: start - origin });

  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [spaceId]);

  const handleCategoryClick = useCategoryHandler(setClosedCategories, (categoryId) =>
    closedCategories.has(categoryId)
  );

  const getToLink = (roomId: string) =>
    getSpaceRoomPath(spaceIdOrAlias, aliasOrRoomId(rooms, roomId));
  const { openThread } = useRoomThreadNavigation();
  const threadCategoryId = makeNavCategoryId(spaceId, 'threads');
  const selectedRoom = selectedRoomId ? rooms.get(selectedRoomId) : undefined;
  const threadRoomId = selectedRoom && !selectedRoom.isSpace ? selectedRoom.roomId : undefined;

  return (
    <PageNav>
      <SpaceHeader />
      <PageNavContent scrollRef={scrollRef} data-testid="space-room-list">
        <Box key={spaceId} direction="Column" gap="300">
          {space?.tombstoned && space.successor && (
            <SpaceTombstone roomId={spaceId} replacementRoomId={space.successor} />
          )}
          <NavCategory>
            <NavItem variant="Background" radii="400" aria-selected={lobbySelected}>
              <NavLink to={getSpaceLobbyPath(spaceIdOrAlias)}>
                <NavItemContent>
                  <Box as="span" grow="Yes" alignItems="Center" gap="200">
                    <Avatar size="200" radii="400">
                      <Icon src={Icons.Flag} size="100" filled={lobbySelected} />
                    </Avatar>
                    <Box as="span" grow="Yes">
                      <Text as="span" size="Inherit" truncate>
                        Lobby
                      </Text>
                    </Box>
                  </Box>
                </NavItemContent>
              </NavLink>
            </NavItem>
            <NavItem variant="Background" radii="400" aria-selected={searchSelected}>
              <NavLink to={getSpaceSearchPath(spaceIdOrAlias)}>
                <NavItemContent>
                  <Box as="span" grow="Yes" alignItems="Center" gap="200">
                    <Avatar size="200" radii="400">
                      <Icon src={Icons.MessageSearch} size="100" filled={searchSelected} />
                    </Avatar>
                    <Box as="span" grow="Yes">
                      <Text as="span" size="Inherit" truncate>
                        Message Search
                      </Text>
                    </Box>
                  </Box>
                </NavItemContent>
              </NavLink>
            </NavItem>
          </NavCategory>
          <PinnedRoomsCategory
            allPinnedRoomIds={pinnedRoomIds}
            roomIds={pinnedSpaceRooms}
            visibleRoomIds={visiblePinnedRooms}
            selectedRoomId={selectedRoomId ?? undefined}
            categoryId={pinnedCategoryId}
            closed={closedCategories.has(pinnedCategoryId)}
            onCategoryClick={handleCategoryClick}
            scrollRef={scrollRef}
            getLinkPath={getToLink}
            getNotificationMode={(roomId) =>
              getRoomNotificationMode(notificationPreferences, roomId)
            }
            showAvatar={(roomId) => mDirects.has(roomId)}
            direct={(roomId) => mDirects.has(roomId)}
          />
          <NavCategory
            ref={roomListRef}
            style={{
              height: virtualizer.getTotalSize(),
              position: 'relative',
            }}
          >
            {virtualizer.getVirtualItems().map((vItem) => {
              const item = visibleUnpinnedHierarchy[vItem.index];
              if (!item) return null;
              const { roomId } = item;

              if (item.space) {
                const categoryId = makeNavCategoryId(spaceId, roomId);

                return (
                  <VirtualTile
                    virtualItem={vItem}
                    key={vItem.key}
                    ref={virtualizer.measureElement}
                    style={tileTop(vItem.start, roomsOrigin)}
                  >
                    <div style={{ paddingTop: vItem.index === 0 ? undefined : config.space.S400 }}>
                      <NavCategoryHeader>
                        <RoomNavCategoryButton
                          data-category-id={categoryId}
                          onClick={handleCategoryClick}
                          closed={closedCategories.has(categoryId)}
                        >
                          {roomId === spaceId ? 'Rooms' : rooms.get(roomId)?.name}
                        </RoomNavCategoryButton>
                      </NavCategoryHeader>
                    </div>
                  </VirtualTile>
                );
              }

              return (
                <VirtualTile
                  virtualItem={vItem}
                  key={vItem.key}
                  ref={virtualizer.measureElement}
                  style={tileTop(vItem.start, roomsOrigin)}
                >
                  <RoomNavItem
                    roomId={roomId}
                    selected={selectedRoomId === roomId}
                    showAvatar={mDirects.has(roomId)}
                    direct={mDirects.has(roomId)}
                    linkPath={getToLink(roomId)}
                    notificationMode={getRoomNotificationMode(notificationPreferences, roomId)}
                  />
                </VirtualTile>
              );
            })}
          </NavCategory>
          {mutedRooms.length > 0 && (
            <NavCategory>
              <NavCategoryHeader>
                <RoomNavCategoryButton
                  data-category-id={mutedCategoryId}
                  onClick={handleCategoryClick}
                  closed={closedCategories.has(mutedCategoryId)}
                >
                  Muted
                </RoomNavCategoryButton>
              </NavCategoryHeader>
              <div
                ref={mutedListRef}
                style={{
                  position: 'relative',
                  height: mutedVirtualizer.getTotalSize(),
                }}
              >
                {mutedVirtualizer.getVirtualItems().map((vItem) => {
                  const roomId = visibleMutedRooms[vItem.index];

                  return (
                    <VirtualTile
                      virtualItem={vItem}
                      key={vItem.key}
                      ref={mutedVirtualizer.measureElement}
                      style={tileTop(vItem.start, mutedOrigin)}
                    >
                      <RoomNavItem
                        roomId={roomId}
                        selected={selectedRoomId === roomId}
                        showAvatar={mDirects.has(roomId)}
                        direct={mDirects.has(roomId)}
                        linkPath={getToLink(roomId)}
                        notificationMode={getRoomNotificationMode(notificationPreferences, roomId)}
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
            categoryId={threadCategoryId}
            closed={closedCategories.has(threadCategoryId)}
            onCategoryClick={handleCategoryClick}
            onThreadClick={openThread}
          />
        </Box>
      </PageNavContent>
    </PageNav>
  );
}
