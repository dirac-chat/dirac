import React, { MouseEventHandler, useCallback, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Box, Chip, Icon, IconButton, Icons, Line, Scroll, Spinner, Text, config } from 'folds';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { useAtom, useAtomValue } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { NotListedNotice, unlistedRoomsAtom } from '../../components/create-room';
import { Page, PageContent, PageContentCenter, PageHeroSection } from '../../components/page';
import {
  GetJoinedRoom,
  HierarchyItem,
  HierarchyItemSpace,
  HierarchyRoom,
  hierarchyRoomShown,
  useSpaceHierarchy,
} from '../../hooks/useSpaceHierarchy';
import { VirtualTile } from '../../components/virtualizer';
import { makeSpaceRoomsAtom } from '../../state/spaceRooms';
import { MembersDrawer } from '../room/MembersDrawer';
import { useSetting } from '../../state/hooks/settings';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { settingsAtom } from '../../state/settings';
import { LobbyHeader } from './LobbyHeader';
import { LobbyHero } from './LobbyHero';
import { ScrollTopContainer } from '../../components/scroll-top-container';
import { useElementSizeObserver } from '../../hooks/useElementSizeObserver';
import { mDirectAtom } from '../../state/mDirectList';
import { makeLobbyCategoryId } from '../../state/closedLobbyCategories';
import { useCategoryHandler } from '../../hooks/useCategoryHandler';
import { allRoomsAtom } from '../../state/room-list/roomList';
import { rateLimitedActions } from '../../utils/matrix';
import { getSpaceRoomPath } from '../../pages/pathUtils';
import { StateEvent } from '../../../types/matrix/room';
import { CanDropCallback, useDnDMonitor } from './DnD';
import { ASCIILexicalTable, orderKeys } from '../../utils/ASCIILexicalTable';
import { useClosedLobbyCategoriesAtom } from '../../state/hooks/closedLobbyCategories';
import {
  InCinnySpacesContent,
  parseSidebarItems,
  sidebarContent,
  sidebarItemWithout,
  useSidebarItems,
} from '../../hooks/useSidebarItems';
import { useOrphanSpaces } from '../../state/hooks/roomSelectors';
import { roomToParentsAtom } from '../../state/room/roomToParents';
import { AccountDataEvent } from '../../../types/matrix/accountData';
import { SpaceHierarchy } from './SpaceHierarchy';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { getRoomPermissionsAPI, RoomPermissionsAPI } from '../../hooks/useRoomPermissions';
import { IPowerLevels } from '../../hooks/usePowerLevels';
import {
  privilegedCreators,
  roomPermissions,
  useRoomDetails,
  useRoomsDetails,
} from '../../hooks/useRoomDetails';
import { useAccountDataContent, useRooms } from '../../hooks/useRooms';
import { useSpaceId } from '../../hooks/useSpaceRooms';
import { useAccount, useCommand } from '../../../backend/hooks';
import { JsonValue } from '../../../backend/protocol.gen';
import { aliasOrRoomId } from '../../state/rooms';
import { isListed, useSpaceChildState } from './spaceChildren';
import { followsSpaces, JoinRules, moveRoom } from './moveRoom';
import { homeserverStateReader } from '../../utils/homeserverState';
import { DropFailure } from './DropFailure';

/** What the lobby says when a new order could not be saved. */
const orderFailure = (error: unknown): Error =>
  new Error(
    `The new order could not be saved in full. (${
      error instanceof Error ? error.message : String(error)
    })`
  );

const useCanDropLobbyItem = (
  spaceId: string,
  roomsPermissions: Map<string, RoomPermissionsAPI>,
  getRoom: GetJoinedRoom
): CanDropCallback => {
  const userId = useAccount();

  const canDropSpace: CanDropCallback = useCallback(
    (item, container) => {
      if (!('space' in container.item)) {
        // can not drop around rooms.
        // space can only be drop around other spaces
        return false;
      }

      const containerSpaceId = spaceId;

      const permissions = roomsPermissions.get(containerSpaceId);

      if (
        getRoom(containerSpaceId) === undefined ||
        !permissions?.stateEvent(StateEvent.SpaceChild, userId)
      ) {
        return false;
      }

      return true;
    },
    [spaceId, roomsPermissions, getRoom, userId]
  );

  const canDropRoom: CanDropCallback = useCallback(
    (item, container) => {
      const containerSpaceId =
        'space' in container.item ? container.item.roomId : container.item.parentId;

      const draggingOutsideSpace = item.parentId !== containerSpaceId;
      // The room leaves the space it is in: that needs the right to change
      // what it lists, checked again here as it may have changed since the drag began.
      if (
        draggingOutsideSpace &&
        !(
          item.parentId &&
          roomsPermissions.get(item.parentId)?.stateEvent(StateEvent.SpaceChild, userId)
        )
      ) {
        return false;
      }
      const restrictedItem = followsSpaces(getRoom(item.roomId)?.joinRule);

      // check and do not allow restricted room to be dragged outside
      // current space if can't change `m.room.join_rules` `content.allow`
      if (draggingOutsideSpace && restrictedItem) {
        const itemPermissions = roomsPermissions.get(item.roomId);

        const canChangeJoinRuleAllow = !!itemPermissions?.stateEvent(
          StateEvent.RoomJoinRules,
          userId
        );
        if (!canChangeJoinRuleAllow) {
          return false;
        }
      }

      const permissions = containerSpaceId ? roomsPermissions.get(containerSpaceId) : undefined;
      if (
        !containerSpaceId ||
        getRoom(containerSpaceId) === undefined ||
        !permissions?.stateEvent(StateEvent.SpaceChild, userId)
      ) {
        return false;
      }
      return true;
    },
    [userId, getRoom, roomsPermissions]
  );

  const canDrop: CanDropCallback = useCallback(
    (item, container): boolean => {
      if (item.roomId === container.item.roomId || item.roomId === container.nextRoomId) {
        // can not drop before or after itself
        return false;
      }

      // if we are dragging a space
      if ('space' in item) {
        return canDropSpace(item, container);
      }

      return canDropRoom(item, container);
    },
    [canDropSpace, canDropRoom]
  );

  return canDrop;
};

function LobbyContent({ onTopChange }: { onTopChange: (onTop: boolean) => void }) {
  const navigate = useNavigate();
  const userId = useAccount();
  const command = useCommand();
  const queryClient = useQueryClient();
  const rooms = useRooms();
  const mDirects = useAtomValue(mDirectAtom);
  const allRooms = useAtomValue(allRoomsAtom);
  const allJoinedRooms = useMemo(() => new Set(allRooms), [allRooms]);
  const spaceId = useSpaceId();
  const lex = useMemo(() => new ASCIILexicalTable(' '.charCodeAt(0), '~'.charCodeAt(0), 6), []);
  const { io: childIO } = useSpaceChildState();
  const readState = useMemo(() => homeserverStateReader(command), [command]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const heroSectionRef = useRef<HTMLDivElement>(null);
  const [heroSectionHeight, setHeroSectionHeight] = useState<number>();
  const spaceRoomsAtom = useMemo(() => makeSpaceRoomsAtom(userId), [userId]);
  const [spaceRooms, setSpaceRooms] = useAtom(spaceRoomsAtom);
  const [closedCategories, setClosedCategories] = useAtom(useClosedLobbyCategoriesAtom());
  const roomToParents = useAtomValue(roomToParentsAtom);
  const orphanSpaces = useOrphanSpaces(rooms, allRoomsAtom, roomToParents);
  const spacesContent = useAccountDataContent<InCinnySpacesContent>(AccountDataEvent.CinnySpaces);
  const [sidebarItems, localEchoSidebarItems] = useSidebarItems(orphanSpaces);
  const sidebarSpaces = useMemo(() => {
    const sideSpaces = sidebarItems.flatMap((item) => {
      if (typeof item === 'string') return item;
      return item.content;
    });

    return new Set(sideSpaces);
  }, [sidebarItems]);

  const [spacesItems, setSpacesItem] = useState<Map<string, HierarchyRoom>>(() => new Map());

  useElementSizeObserver(
    useCallback(() => heroSectionRef.current, []),
    useCallback((w, height) => setHeroSectionHeight(height), [])
  );

  // Joined rooms only; the cards read their rooms' summaries themselves.
  const getRoom: GetJoinedRoom = useCallback(
    (rId: string) => (allJoinedRooms.has(rId) ? rooms.get(rId) : undefined),
    [rooms, allJoinedRooms]
  );

  const [draggingItem, setDraggingItem] = useState<HierarchyItem>();
  const hierarchy = useSpaceHierarchy(
    spaceId,
    spaceRooms,
    getRoom,
    useCallback(
      (childId) =>
        closedCategories.has(makeLobbyCategoryId(spaceId, childId)) ||
        (draggingItem ? 'space' in draggingItem : false),
      [closedCategories, spaceId, draggingItem]
    )
  );

  const virtualizer = useVirtualizer({
    count: hierarchy.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 1,
    overscan: 2,
    paddingStart: heroSectionHeight ?? 258,
    // What is dragged stays in the page, wherever the list scrolls: a browser
    // tells only the element that a drag began on that it ended.
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range);
      if (!draggingItem) return indexes;
      const holder = 'space' in draggingItem ? draggingItem.roomId : draggingItem.parentId;
      const index = hierarchy.findIndex(({ space }) => space.roomId === holder);
      if (index === -1 || indexes.includes(index)) return indexes;
      return [...indexes, index].sort((a, b) => a - b);
    },
  });
  const vItems = virtualizer.getVirtualItems();

  // What the account may do in each joined space on the page, and in the
  // room being dragged (whose join rules a move may change). Not every room:
  // a space can list thousands, and a row's menu reads its own.
  const joinedIds = useMemo(
    () =>
      Array.from(
        new Set([
          ...hierarchy.map((i) => i.space.roomId),
          ...(draggingItem ? [draggingItem.roomId] : []),
        ])
      ).filter((rId) => getRoom(rId) !== undefined),
    [hierarchy, getRoom, draggingItem]
  );
  const roomsDetails = useRoomsDetails(joinedIds);
  const roomsPermissions = useMemo(() => {
    const map = new Map<string, RoomPermissionsAPI>();
    roomsDetails.forEach((details, rId) => map.set(rId, roomPermissions(details)));
    return map;
  }, [roomsDetails]);

  const canDrop: CanDropCallback = useCanDropLobbyItem(spaceId, roomsPermissions, getRoom);

  const [reorderSpaceState, reorderSpace] = useAsyncCallback(
    useCallback(
      async (item: HierarchyItemSpace, containerItem: HierarchyItem) => {
        if (!item.parentId) return;

        const itemSpaces: HierarchyItemSpace[] = hierarchy
          .map((i) => i.space)
          .filter((i) => i.roomId !== item.roomId);

        const beforeIndex = itemSpaces.findIndex((i) => i.roomId === containerItem.roomId);
        const insertIndex = beforeIndex + 1;

        itemSpaces.splice(insertIndex, 0, {
          ...item,
          content: { ...item.content, order: undefined },
        });

        const currentOrders = itemSpaces.map((i) => {
          if (typeof i.content.order === 'string' && lex.has(i.content.order)) {
            return i.content.order;
          }
          return undefined;
        });

        const newOrders = orderKeys(lex, currentOrders);

        const reorders = newOrders
          ?.map((orderKey, index) => ({
            item: itemSpaces[index],
            orderKey,
          }))
          .filter((reorder, index) => {
            if (!reorder.item.parentId) return false;
            const parentPermissions = roomsPermissions.get(reorder.item.parentId);
            if (!parentPermissions) return false;

            const canEdit = parentPermissions.stateEvent(StateEvent.SpaceChild, userId);
            return canEdit && reorder.orderKey !== currentOrders[index];
          });

        if (reorders) {
          const failures = await rateLimitedActions(
            reorders,
            async (reorder) => {
              const { parentId } = reorder.item;
              if (!parentId) return;
              // Read right before each write, and again on a retry: what
              // another admin wrote meanwhile is kept, and a link removed
              // meanwhile stays removed.
              const stored = await childIO.read(parentId, reorder.item.roomId);
              if (!isListed(stored)) return;
              await childIO.write(parentId, reorder.item.roomId, {
                ...stored,
                order: reorder.orderKey,
              });
            },
            { stopOnFailure: true }
          );
          if (failures.length > 0) throw orderFailure(failures[0].error);
        }
      },
      [userId, hierarchy, lex, roomsPermissions, childIO]
    )
  );
  const reorderingSpace = reorderSpaceState.status === AsyncStatus.Loading;

  const [reorderRoomState, reorderRoom] = useAsyncCallback(
    useCallback(
      async (item: HierarchyItem, containerItem: HierarchyItem) => {
        const itemRoom = getRoom(item.roomId);
        if (!item.parentId) {
          return;
        }
        const containerParentId: string | undefined =
          'space' in containerItem ? containerItem.roomId : containerItem.parentId;
        if (!containerParentId) return;
        const fromParentId = item.parentId;

        // The room leaves its old place: listed twice, the later of its two
        // new orders would win and put it after the others.
        const itemSpaces = Array.from(
          hierarchy?.find((i) => i.space.roomId === containerParentId)?.rooms ?? []
        ).filter((i) => i.roomId !== item.roomId);

        const beforeItem: HierarchyItem | undefined =
          'space' in containerItem ? undefined : containerItem;
        const beforeIndex = itemSpaces.findIndex((i) => i.roomId === beforeItem?.roomId);
        const insertIndex = beforeIndex + 1;

        itemSpaces.splice(insertIndex, 0, {
          ...item,
          parentId: containerParentId,
          content: { ...item.content, order: undefined },
        });

        const currentOrders = itemSpaces.map((i) => {
          if (typeof i.content.order === 'string' && lex.has(i.content.order)) {
            return i.content.order;
          }
          return undefined;
        });

        const newOrders = orderKeys(lex, currentOrders);

        const reorders = newOrders
          ?.map((orderKey, index) => ({
            item: itemSpaces[index],
            orderKey,
          }))
          .filter((reorder, index) => reorder.item && reorder.orderKey !== currentOrders[index]);

        const name = (roomId: string) => {
          const room = getRoom(roomId);
          return room?.name ? `"${room.name}"` : roomId;
        };
        await moveRoom(
          {
            readChild: (parentId, roomId) => childIO.read(parentId, roomId),
            writeChild: (parentId, roomId, content) => childIO.write(parentId, roomId, content),
            readJoinRules: (roomId) =>
              readState(roomId, StateEvent.RoomJoinRules, '') as Promise<JoinRules | undefined>,
            writeJoinRules: (roomId, content) =>
              command('room.setState', {
                roomId,
                type: StateEvent.RoomJoinRules,
                stateKey: '',
                content: content as JsonValue,
              }),
            mayChange: async (roomId, type) => {
              const levels = await readState(roomId, StateEvent.RoomPowerLevels, '');
              const details = roomsDetails.get(roomId);
              // Who created the room never changes, so what synced is enough.
              if (!details) return undefined;
              return getRoomPermissionsAPI(
                privilegedCreators(details),
                (levels ?? {}) as IPowerLevels
              ).stateEvent(type, userId);
            },
            name,
          },
          {
            roomId: item.roomId,
            from: fromParentId,
            to: containerParentId,
            joined: itemRoom !== undefined,
            joinRule: itemRoom
              ? itemRoom.joinRule
              : hierarchyRoomShown(queryClient, userId, fromParentId, item.roomId)?.join_rule,
            orders: (reorders ?? []).map((reorder) => ({
              roomId: reorder.item.roomId,
              order: reorder.orderKey,
            })),
          }
        );
      },
      [hierarchy, lex, getRoom, command, childIO, readState, queryClient, userId, roomsDetails]
    )
  );
  const reorderingRoom = reorderRoomState.status === AsyncStatus.Loading;
  // Rooms created in a space on this page after their form was closed, that
  // the space did not take.
  const [unlisted, setUnlisted] = useAtom(unlistedRoomsAtom);
  const unlistedHere = useMemo(
    () => unlisted.filter((failure) => hierarchy.some((i) => i.space.roomId === failure.parentId)),
    [unlisted, hierarchy]
  );
  const dropUnlisted = useCallback(
    (roomId: string) => setUnlisted((kept) => kept.filter((failure) => failure.roomId !== roomId)),
    [setUnlisted]
  );
  const reordering = reorderingRoom || reorderingSpace;
  // A failed change shows at the place it was dropped, where the user is looking.
  const [dropFailure, setDropFailure] = useState<DropFailure>();

  useDnDMonitor(
    scrollRef,
    setDraggingItem,
    useCallback(
      (item, container) => {
        setDropFailure(undefined);
        if (!canDrop(item, container)) {
          return;
        }
        const at = { parentId: container.item.parentId, afterId: container.item.roomId };
        const fail = (error: unknown) =>
          setDropFailure({
            ...at,
            message: error instanceof Error ? error.message : String(error),
          });
        if ('space' in item) {
          reorderSpace(item, container.item).catch(fail);
        } else {
          reorderRoom(item, container.item).catch(fail);
        }
      },
      [reorderRoom, reorderSpace, canDrop]
    )
  );

  const handleSpacesFound = useCallback(
    (sItems: HierarchyRoom[]) => {
      setSpaceRooms({ type: 'PUT', roomIds: sItems.map((i) => i.room_id) });
      setSpacesItem((current) => {
        if (sItems.every((item) => current.get(item.room_id) === item)) return current;
        const newItems = new Map(current);
        sItems.forEach((item) => newItems.set(item.room_id, item));
        return newItems;
      });
    },
    [setSpaceRooms]
  );

  const handleCategoryClick = useCategoryHandler(setClosedCategories, (categoryId) =>
    closedCategories.has(categoryId)
  );

  const handleOpenRoom: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const rId = evt.currentTarget.getAttribute('data-room-id');
    if (!rId) return;
    const pSpaceIdOrAlias = aliasOrRoomId(rooms, spaceId);
    navigate(getSpaceRoomPath(pSpaceIdOrAlias, aliasOrRoomId(rooms, rId)));
  };

  const togglePinToSidebar = useCallback(
    (rId: string) => {
      const newItems = sidebarItemWithout(sidebarItems, rId);
      if (!sidebarSpaces.has(rId)) {
        newItems.push(rId);
      }
      const content = sidebarContent(spacesContent, newItems);
      localEchoSidebarItems(parseSidebarItems(rooms, orphanSpaces, content));
      command('account.setData', { type: AccountDataEvent.CinnySpaces, content }).catch(
        () => undefined
      );
    },
    [
      sidebarItems,
      sidebarSpaces,
      spacesContent,
      localEchoSidebarItems,
      rooms,
      orphanSpaces,
      command,
    ]
  );

  return (
    <Box style={{ position: 'relative' }} grow="Yes">
      <Scroll ref={scrollRef} hideTrack visibility="Hover">
        <PageContent>
          <PageContentCenter data-testid="space-lobby">
            <ScrollTopContainer
              scrollRef={scrollRef}
              anchorRef={heroSectionRef}
              onVisibilityChange={onTopChange}
            >
              <IconButton
                onClick={() => virtualizer.scrollToOffset(0)}
                variant="SurfaceVariant"
                radii="Pill"
                outlined
                size="300"
                aria-label="Scroll to Top"
              >
                <Icon src={Icons.ChevronTop} size="300" />
              </IconButton>
            </ScrollTopContainer>
            <div
              style={{
                position: 'relative',
                height: virtualizer.getTotalSize(),
              }}
            >
              <PageHeroSection ref={heroSectionRef} style={{ paddingTop: 0 }}>
                <LobbyHero />
                {unlistedHere.map((failure) => (
                  <NotListedNotice
                    key={failure.roomId}
                    error={failure}
                    onListed={dropUnlisted}
                    withCalls
                  />
                ))}
              </PageHeroSection>
              {vItems.map((vItem) => {
                const item = hierarchy[vItem.index];
                if (!item) return null;
                const nextSpaceId = hierarchy[vItem.index + 1]?.space.roomId;

                const categoryId = makeLobbyCategoryId(spaceId, item.space.roomId);

                return (
                  <VirtualTile
                    virtualItem={vItem}
                    style={{
                      paddingTop: vItem.index === 0 ? 0 : config.space.S500,
                    }}
                    ref={virtualizer.measureElement}
                    key={vItem.index}
                  >
                    <SpaceHierarchy
                      spaceItem={item.space}
                      summary={spacesItems.get(item.space.roomId)}
                      roomItems={item.rooms}
                      allJoinedRooms={allJoinedRooms}
                      mDirects={mDirects}
                      roomsPermissions={roomsPermissions}
                      categoryId={categoryId}
                      closed={
                        closedCategories.has(categoryId) ||
                        (draggingItem ? 'space' in draggingItem : false)
                      }
                      handleClose={handleCategoryClick}
                      draggingItem={draggingItem}
                      onDragging={setDraggingItem}
                      canDrop={canDrop}
                      disabledReorder={reordering}
                      nextSpaceId={nextSpaceId}
                      getRoom={getRoom}
                      pinned={sidebarSpaces.has(item.space.roomId)}
                      togglePinToSidebar={togglePinToSidebar}
                      onSpacesFound={handleSpacesFound}
                      onOpenRoom={handleOpenRoom}
                      dropFailure={dropFailure}
                    />
                  </VirtualTile>
                );
              })}
            </div>
            {reordering && (
              <Box
                style={{
                  position: 'absolute',
                  bottom: config.space.S400,
                  left: 0,
                  right: 0,
                  zIndex: 2,
                  pointerEvents: 'none',
                }}
                justifyContent="Center"
              >
                <Chip
                  variant="Secondary"
                  outlined
                  radii="Pill"
                  before={<Spinner variant="Secondary" fill="Soft" size="100" />}
                >
                  <Text size="L400">Reordering</Text>
                </Chip>
              </Box>
            )}
          </PageContentCenter>
        </PageContent>
      </Scroll>
    </Box>
  );
}

/**
 * A space's lobby: everything the space and the spaces below it hold,
 * joined or not, and the means to arrange it for those who may.
 */
export function Lobby() {
  const spaceId = useSpaceId();
  const details = useRoomDetails(spaceId);
  const permissions = useMemo(() => details && roomPermissions(details), [details]);
  const [isDrawer, setDrawer] = useSetting(settingsAtom, 'isPeopleDrawer');
  const screenSize = useScreenSizeContext();
  const [scroll, setScroll] = useState({ spaceId, onTop: true });
  const showProfile = scroll.spaceId === spaceId && !scroll.onTop;
  if (scroll.spaceId !== spaceId) setScroll({ spaceId, onTop: true });
  const onTopChange = useCallback((onTop: boolean) => setScroll({ spaceId, onTop }), [spaceId]);

  return (
    <Box grow="Yes">
      <Page>
        <LobbyHeader showProfile={showProfile} permissions={permissions} />
        <LobbyContent key={spaceId} onTopChange={onTopChange} />
      </Page>
      {screenSize === ScreenSize.Desktop && isDrawer && (
        <>
          <Line variant="Background" direction="Vertical" size="300" />
          <MembersDrawer roomId={spaceId} onClose={() => setDrawer(false)} />
        </>
      )}
    </Box>
  );
}
