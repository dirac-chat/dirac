import React, {
  MouseEventHandler,
  RefObject,
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Avatar,
  Box,
  Button,
  Icon,
  IconButton,
  Icons,
  Menu,
  MenuItem,
  RectCords,
  Text,
  config,
  toRem,
} from 'folds';
import { useNavigate } from 'react-router-dom';
import { Virtualizer, useVirtualizer } from '@tanstack/react-virtual';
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
  NavItem,
  NavItemContent,
  NavLink,
} from '../../../components/nav';
import {
  getHomeInvitesPath,
  getHomeNewChatPath,
  getHomeNotificationsPath,
  getHomeSearchPath,
  getHomeRoomPath,
} from '../../pathUtils';
import {
  useHomeNewChatSelected,
  useHomeSearchSelected,
  useHomeSelected,
} from '../../../hooks/router/useHomeSelected';
import {
  useInboxInvitesSelected,
  useInboxNotificationsSelected,
} from '../../../hooks/router/useInbox';
import { useSelectedRoom } from '../../../hooks/router/useSelectedRoom';
import { useSelectedThread } from '../../../hooks/router/useSelectedThread';
import { useRoomThreadNavigation } from '../../../hooks/router/useRoomThreadNavigation';
import { ExploreEntry } from '../../../features/explore-rooms';
import { useHomeRooms } from './useHomeRooms';
import { useDirectRooms } from '../direct/useDirectRooms';
import { useRoomList, useRooms } from '../../../hooks/useRooms';
import { MarkAsReadMenuItem } from '../../../components/MarkAsReadMenuItem';
import { aliasOrRoomId, byActivity, byName } from '../../../state/rooms';
import { VirtualTile } from '../../../components/virtualizer';
import {
  PinnedRoomsCategory,
  RoomNavCategoryButton,
  RoomNavItem,
  RoomThreadsCategory,
  useJoinAddressPrompt,
} from '../../../features/room-nav';
import { makeNavCategoryId } from '../../../state/closedNavCategories';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { allInvitesAtom } from '../../../state/room-list/inviteList';
import { useCategoryHandler } from '../../../hooks/useCategoryHandler';
import { useNavToActivePathMapper } from '../../../hooks/useNavToActivePathMapper';
import { FindRoomBar } from '../../../components/find-room-bar/FindRoomBar';
import { PageNav, PageNavHeader, PageNavContent } from '../../../components/page';
import { useRoomsUnread } from '../../../state/hooks/unread';
import { useClosedNavCategoriesAtom } from '../../../state/hooks/closedNavCategories';
import { stopPropagation } from '../../../utils/keyboard';
import { useOpenCreateBox } from '../../../state/createBox';
import { navigateAfterModalHistory } from '../../../hooks/useModalHistoryClose';
import {
  RoomsNotificationPreferences,
  getRoomNotificationMode,
  shouldShowRoomWhenSectionCollapsed,
  shouldHideRoomActivityOutsideRoom,
  useRoomsNotificationPreferencesContext,
} from '../../../hooks/useRoomsNotificationPreferences';
import { usePinnedRoomIds, usePinnedRooms } from '../../../hooks/usePinnedRooms';
import { PopOut } from '../../../components/popout';
import { TouchReach } from '../../../styles/TouchReach.css';
import { UnreadBadge, unreadWords } from '../../../components/unread-badge';
import { WarmInviteSenders } from '../inbox/useInvitations';
import { waysToBeginAtom } from '../../../state/waysToBegin';

type HomeMenuProps = {
  requestClose: () => void;
};
/**
 * Marking read, as the Home and Direct Messages menus did: the direct chats
 * on their own, the rooms on their own, each with all of its rooms (muted and
 * collapsed ones too, as before).
 */
const HomeMenu = forwardRef<HTMLDivElement, HomeMenuProps>(({ requestClose }, ref) => {
  const directs = useDirectRooms();
  const rooms = useHomeRooms();
  const directsUnread = useRoomsUnread(directs, roomToUnreadAtom);
  const roomsUnread = useRoomsUnread(rooms, roomToUnreadAtom);

  return (
    <Menu ref={ref} style={{ maxWidth: toRem(220), width: '100vw' }}>
      <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
        <MarkAsReadMenuItem
          label="Mark People as Read"
          roomIds={directs}
          requestClose={requestClose}
          size="300"
          radii="300"
          aria-disabled={!directsUnread}
        />
        <MarkAsReadMenuItem
          label="Mark Rooms as Read"
          roomIds={rooms}
          requestClose={requestClose}
          size="300"
          radii="300"
          aria-disabled={!roomsUnread}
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
      <PageNavHeader outlined={false}>
        <Box alignItems="Center" grow="Yes" gap="300">
          <Box grow="Yes">
            <Text size="H4" truncate>
              Home
            </Text>
          </Box>
          <Box>
            <IconButton
              aria-pressed={!!menuAnchor}
              aria-label="Home options"
              variant="Background"
              onClick={handleOpenMenu}
            >
              <Icon src={Icons.VerticalDots} size="200" />
            </IconButton>
          </Box>
        </Box>
      </PageNavHeader>
      <FindRoomBar />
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

function NotificationsNavItem() {
  const selected = useInboxNotificationsSelected();
  return (
    <NavItem
      variant="Background"
      radii="400"
      aria-selected={selected}
      data-testid="home-notifications"
    >
      <NavLink to={getHomeNotificationsPath()}>
        <NavItemContent>
          <Box as="span" grow="Yes" alignItems="Center" gap="200">
            <Avatar size="200" radii="400">
              <Icon src={Icons.MessageUnread} size="100" filled={selected} />
            </Avatar>
            <Box as="span" grow="Yes">
              <Text as="span" size="Inherit" truncate>
                Notifications
              </Text>
            </Box>
          </Box>
        </NavItemContent>
      </NavLink>
    </NavItem>
  );
}

/**
 * One row for the invites, with their count, as the old Inbox had: the
 * invites page sorts them into people the user knows, strangers and likely
 * spam before any name is shown. It stays when there are none, for the
 * filters and the invites declined from there.
 */
function InvitesNavItem() {
  const selected = useInboxInvitesSelected();
  const inviteCount = useAtomValue(allInvitesAtom).length;

  return (
    <NavItem
      variant="Background"
      radii="400"
      highlight={inviteCount > 0}
      aria-selected={selected}
      data-testid="home-invites"
    >
      <NavLink to={getHomeInvitesPath()}>
        <NavItemContent>
          <Box as="span" grow="Yes" alignItems="Center" gap="200">
            <Avatar size="200" radii="400">
              <Icon src={Icons.Mail} size="100" filled={selected} />
            </Avatar>
            <Box as="span" grow="Yes">
              <Text as="span" size="Inherit" truncate>
                Invites
              </Text>
            </Box>
            {inviteCount > 0 && (
              <UnreadBadge
                highlight
                count={inviteCount}
                label={unreadWords({
                  total: inviteCount,
                  highlight: inviteCount,
                  invites: inviteCount,
                })}
              />
            )}
          </Box>
        </NavItemContent>
      </NavLink>
    </NavItem>
  );
}

/** The message search of the Home list, as every space's list has its own. */
function MessageSearchNavItem() {
  const selected = useHomeSearchSelected();
  return (
    <NavItem
      variant="Background"
      radii="400"
      aria-selected={selected}
      data-testid="home-message-search"
    >
      <NavLink to={getHomeSearchPath()}>
        <NavItemContent>
          <Box as="span" grow="Yes" alignItems="Center" gap="200">
            <Avatar size="200" radii="400">
              <Icon src={Icons.MessageSearch} size="100" filled={selected} />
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
  );
}

type SectionAddProps = {
  label: string;
  pressed?: boolean;
  onClick: MouseEventHandler<HTMLButtonElement>;
};
/** The "+" at the end of a section's header. */
function SectionAdd({ label, pressed, onClick }: SectionAddProps) {
  return (
    <IconButton
      className={TouchReach}
      size="300"
      radii="300"
      variant="Background"
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      onClick={onClick}
    >
      <Icon size="50" src={Icons.Plus} />
    </IconButton>
  );
}

/** The "+" of the Rooms section: create a room, or join one by its address. */
function RoomsAdd() {
  const create = useOpenCreateBox();
  const [anchor, setAnchor] = useState<RectCords>();
  const [openPrompt, prompt] = useJoinAddressPrompt(getHomeRoomPath);
  return (
    <>
      <SectionAdd
        label="Add a room"
        pressed={!!anchor}
        onClick={(evt) => {
          const cords = evt.currentTarget.getBoundingClientRect();
          setAnchor((current) => (current ? undefined : cords));
        }}
      />
      <PopOut
        anchor={anchor}
        position="Bottom"
        align="End"
        offset={6}
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              returnFocusOnDeactivate: false,
              onDeactivate: () => setAnchor(undefined),
              clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
              allowOutsideClick: drawerAwareAllowOutsideClick,
              isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
              isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
              escapeDeactivates: stopPropagation,
            }}
          >
            <Menu>
              <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
                <MenuItem
                  size="300"
                  radii="300"
                  before={<Icon size="100" src={Icons.Plus} />}
                  onClick={() => {
                    // On a phone the menu is a drawer with its own history
                    // entry: it is taken back before the next page opens, or
                    // Back would come to it again.
                    navigateAfterModalHistory(() => {
                      setAnchor(undefined);
                      create({ kind: 'room' });
                    });
                  }}
                >
                  <Text size="T300">Create Room</Text>
                </MenuItem>
                <MenuItem
                  size="300"
                  radii="300"
                  before={<Icon size="100" src={Icons.Link} />}
                  onClick={() => {
                    navigateAfterModalHistory(() => {
                      setAnchor(undefined);
                      openPrompt();
                    });
                  }}
                >
                  <Text size="T300">Join with Address</Text>
                </MenuItem>
              </Box>
            </Menu>
          </FocusTrap>
        }
      />
      {prompt}
    </>
  );
}

function HomeEmpty() {
  const navigate = useNavigate();
  const create = useOpenCreateBox();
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
            You do not have any rooms or direct messages yet.
          </Text>
        }
        options={
          <>
            <Button onClick={() => navigate(getHomeNewChatPath())} variant="Secondary" size="300">
              <Text size="B300" truncate>
                Direct Message
              </Text>
            </Button>
            <Button onClick={() => create({ kind: 'room' })} variant="Secondary" size="300">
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

/**
 * Where each list starts in the scrolling element, kept current as the
 * sections above it change height (collapsing, pinning, an invite).
 */
const useListOrigins = (
  scrollRef: RefObject<HTMLDivElement | null>,
  listRefs: RefObject<HTMLDivElement | null>[]
): number[] => {
  const [origins, setOrigins] = useState<number[]>(() => listRefs.map(() => 0));
  const measure = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const top = scroll.getBoundingClientRect().top - scroll.scrollTop;
    const next = listRefs.map((ref) =>
      ref.current ? Math.round(ref.current.getBoundingClientRect().top - top) : 0
    );
    setOrigins((current) =>
      current.length === next.length && current.every((value, i) => value === next[i])
        ? current
        : next
    );
    // The refs are stable; the list of them is made anew on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollRef]);
  useLayoutEffect(measure);
  useEffect(() => {
    const content = scrollRef.current?.firstElementChild;
    if (!content) return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, [scrollRef, measure]);
  return origins;
};

type VirtualRoomListProps = {
  roomIds: string[];
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  listRef: RefObject<HTMLDivElement | null>;
  selectedRoomId?: string;
  isDirect: (roomId: string) => boolean;
  getLinkPath: (roomId: string) => string;
  notificationPreferences: RoomsNotificationPreferences;
};
/**
 * A section's rooms, only those near the view mounted: lists can be long.
 * The virtualizer belongs to Home, above the scrolling element: one created
 * inside it would look for that element before it is attached.
 */
function VirtualRoomList({
  roomIds,
  virtualizer,
  listRef,
  selectedRoomId,
  isDirect,
  getLinkPath,
  notificationPreferences,
}: VirtualRoomListProps) {
  return (
    <div ref={listRef} style={{ position: 'relative', height: virtualizer.getTotalSize() }}>
      {virtualizer.getVirtualItems().map((vItem) => {
        const roomId = roomIds[vItem.index];
        const direct = isDirect(roomId);
        // Keyed by room: a row that moves away takes its focus and menu with it.
        return (
          <VirtualTile
            virtualItem={vItem}
            key={vItem.key}
            ref={virtualizer.measureElement}
            style={{ top: vItem.start - virtualizer.options.scrollMargin }}
          >
            <RoomNavItem
              roomId={roomId}
              selected={selectedRoomId === roomId}
              showAvatar={direct}
              direct={direct}
              linkPath={getLinkPath(roomId)}
              notificationMode={getRoomNotificationMode(notificationPreferences, roomId)}
            />
          </VirtualTile>
        );
      })}
    </div>
  );
}

// People keeps the closed state the Direct list's chats had.
const PEOPLE_CATEGORY_ID = makeNavCategoryId('direct', 'direct');
const ROOMS_CATEGORY_ID = makeNavCategoryId('home', 'room');
const PINNED_CATEGORY_ID = makeNavCategoryId('home', 'pinned');
const MUTED_CATEGORY_ID = makeNavCategoryId('home', 'muted');
const THREAD_CATEGORY_ID = makeNavCategoryId('home', 'threads');

/**
 * Home: notifications and invites, then the direct chats (People) and the
 * rooms in no space, with what is pinned above them and what is muted below.
 */
export function Home() {
  const roomLookup = useRooms();
  const navigate = useNavigate();
  const newChatSelected = useHomeNewChatSelected();
  // On a phone Home is also the list behind a page of no list (PageOverHome).
  useNavToActivePathMapper(useHomeSelected() ? 'home' : undefined);
  const scrollRef = useRef<HTMLDivElement>(null);
  const rooms = useHomeRooms();
  const directs = useDirectRooms();
  const inviteCount = useAtomValue(allInvitesAtom).length;
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  const roomToUnread = useAtomValue(roomToUnreadAtom);

  const selectedRoomId = useSelectedRoom();
  const selectedThreadId = useSelectedThread();
  const pinnedRoomIds = usePinnedRoomIds();
  const pinnedRooms = usePinnedRooms();
  const noRooms = rooms.length === 0 && directs.length === 0;
  // The page beside the list offers the ways to begin: the list then only
  // says that it is empty.
  const waysBeside = useAtomValue(waysToBeginAtom);
  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());

  // Home is drawn again whenever a room changes, so that a renamed room, a
  // chat with new activity and a changed alias are in their place and
  // linked as they are now; each order is sorted again only when what it
  // sorts by changed.
  const roomList = useRoomList();
  const directSet = useMemo(() => new Set(directs), [directs]);
  const roomSet = useMemo(() => new Set(rooms), [rooms]);
  const isDirect = (roomId: string) => directSet.has(roomId);
  const getLinkPath = (roomId: string) => getHomeRoomPath(aliasOrRoomId(roomLookup, roomId));

  const roomsByActivity = closedCategories.has(ROOMS_CATEGORY_ID);
  const summaries = useMemo(() => new Map(roomList.map((room) => [room.roomId, room])), [roomList]);
  const directsActivity = useMemo(
    () => directs.map((roomId) => summaries.get(roomId)?.recencyTs).join(' '),
    [summaries, directs]
  );
  const roomsSortKey = useMemo(
    () =>
      rooms
        .map((roomId) => {
          const room = summaries.get(roomId);
          return roomsByActivity ? room?.recencyTs : room?.name;
        })
        .join('\n'),
    [summaries, rooms, roomsByActivity]
  );
  const orderedDirects = useMemo(
    () => Array.from(directs).sort(byActivity(roomLookup)),
    // The activity key stands for what the lookup holds now.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [roomLookup, directs, directsActivity]
  );
  const orderedRooms = useMemo(
    () => Array.from(rooms).sort(roomsByActivity ? byActivity(roomLookup) : byName(roomLookup)),
    // The sort key stands for what the lookup holds now.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [roomLookup, rooms, roomsByActivity, roomsSortKey]
  );

  // Pinned and muted rooms leave their section; a closed section keeps the
  // rooms that should still be seen, and the one that is open.
  const [sortedDirects, sortedRooms, mutedRooms] = useMemo(() => {
    const muted: string[] = [];
    const visible = (categoryId: string, roomIds: string[]) =>
      roomIds.filter((roomId) => {
        if (pinnedRooms.has(roomId)) return false;
        const mode = getRoomNotificationMode(notificationPreferences, roomId);
        if (shouldHideRoomActivityOutsideRoom(mode)) {
          muted.push(roomId);
          return false;
        }
        return (
          !closedCategories.has(categoryId) ||
          shouldShowRoomWhenSectionCollapsed(roomToUnread.get(roomId)) ||
          roomId === selectedRoomId
        );
      });
    const people = visible(PEOPLE_CATEGORY_ID, orderedDirects);
    const others = visible(ROOMS_CATEGORY_ID, orderedRooms);
    return [people, others, muted];
  }, [
    orderedDirects,
    orderedRooms,
    notificationPreferences,
    pinnedRooms,
    closedCategories,
    roomToUnread,
    selectedRoomId,
  ]);

  const sortedPinnedRooms = useMemo(
    () => pinnedRoomIds.filter((roomId) => directSet.has(roomId) || roomSet.has(roomId)),
    [pinnedRoomIds, directSet, roomSet]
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

  // Three lists share one scrolling element, one below the other: each
  // virtualizer is told where its list starts in it.
  const peopleListRef = useRef<HTMLDivElement>(null);
  const roomListRef = useRef<HTMLDivElement>(null);
  const mutedListRef = useRef<HTMLDivElement>(null);
  const [people, roomsOrigin, muted] = useListOrigins(scrollRef, [
    peopleListRef,
    roomListRef,
    mutedListRef,
  ]);
  const virtualOptions = (roomIds: string[], scrollMargin: number) => ({
    count: roomIds.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 38,
    overscan: 10,
    scrollMargin,
    getItemKey: (index: number) => roomIds[index],
  });
  const peopleVirtualizer = useVirtualizer(virtualOptions(sortedDirects, people));
  const roomVirtualizer = useVirtualizer(virtualOptions(sortedRooms, roomsOrigin));
  const mutedVirtualizer = useVirtualizer(virtualOptions(visibleMutedRooms, muted));

  const handleCategoryClick = useCategoryHandler(setClosedCategories, (categoryId) =>
    closedCategories.has(categoryId)
  );
  const { openThread } = useRoomThreadNavigation();
  const threadRoomId =
    selectedRoomId && (directSet.has(selectedRoomId) || roomSet.has(selectedRoomId))
      ? selectedRoomId
      : undefined;

  return (
    <PageNav>
      <HomeHeader />
      <WarmInviteSenders />
      <PageNavContent scrollRef={scrollRef} data-testid="home-room-list">
        <Box direction="Column" gap="300">
          <NavCategory>
            <NotificationsNavItem />
            <InvitesNavItem />
            <MessageSearchNavItem />
            <ExploreEntry />
          </NavCategory>
          {noRooms && waysBeside && (
            <Text size="T300" priority="300" align="Center" style={{ padding: config.space.S400 }}>
              No rooms yet
            </Text>
          )}
          {noRooms && !waysBeside && inviteCount === 0 && <HomeEmpty />}
          {(!noRooms || (!waysBeside && inviteCount > 0)) && (
            <>
              <PinnedRoomsCategory
                roomIds={sortedPinnedRooms}
                visibleRoomIds={visiblePinnedRooms}
                selectedRoomId={selectedRoomId ?? undefined}
                categoryId={PINNED_CATEGORY_ID}
                closed={closedCategories.has(PINNED_CATEGORY_ID)}
                onCategoryClick={handleCategoryClick}
                scrollRef={scrollRef}
                getLinkPath={getLinkPath}
                getNotificationMode={(roomId) =>
                  getRoomNotificationMode(notificationPreferences, roomId)
                }
                showAvatar={isDirect}
                direct={isDirect}
              />
              <NavCategory>
                <NavCategoryHeader>
                  <RoomNavCategoryButton
                    closed={closedCategories.has(PEOPLE_CATEGORY_ID)}
                    data-category-id={PEOPLE_CATEGORY_ID}
                    onClick={handleCategoryClick}
                  >
                    People
                  </RoomNavCategoryButton>
                  <SectionAdd
                    label="Direct Message"
                    pressed={newChatSelected}
                    onClick={() => navigate(getHomeNewChatPath())}
                  />
                </NavCategoryHeader>
                <VirtualRoomList
                  roomIds={sortedDirects}
                  virtualizer={peopleVirtualizer}
                  listRef={peopleListRef}
                  selectedRoomId={selectedRoomId}
                  isDirect={isDirect}
                  getLinkPath={getLinkPath}
                  notificationPreferences={notificationPreferences}
                />
              </NavCategory>
              <NavCategory>
                <NavCategoryHeader>
                  <RoomNavCategoryButton
                    closed={closedCategories.has(ROOMS_CATEGORY_ID)}
                    data-category-id={ROOMS_CATEGORY_ID}
                    onClick={handleCategoryClick}
                  >
                    Rooms
                  </RoomNavCategoryButton>
                  <RoomsAdd />
                </NavCategoryHeader>
                <VirtualRoomList
                  roomIds={sortedRooms}
                  virtualizer={roomVirtualizer}
                  listRef={roomListRef}
                  selectedRoomId={selectedRoomId}
                  isDirect={isDirect}
                  getLinkPath={getLinkPath}
                  notificationPreferences={notificationPreferences}
                />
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
                  <VirtualRoomList
                    roomIds={visibleMutedRooms}
                    virtualizer={mutedVirtualizer}
                    listRef={mutedListRef}
                    selectedRoomId={selectedRoomId}
                    isDirect={isDirect}
                    getLinkPath={getLinkPath}
                    notificationPreferences={notificationPreferences}
                  />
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
            </>
          )}
        </Box>
      </PageNavContent>
    </PageNav>
  );
}
