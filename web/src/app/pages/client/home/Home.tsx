import React, { MouseEventHandler, forwardRef, useMemo, useRef, useState } from 'react';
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
  getHomeCreatePath,
  getHomeInvitesPath,
  getHomeNewChatPath,
  getHomeNotificationsPath,
  getHomeRoomPath,
} from '../../pathUtils';
import {
  useHomeCreateSelected,
  useHomeNewChatSelected,
} from '../../../hooks/router/useHomeSelected';
import {
  useInboxInvitesSelected,
  useInboxNotificationsSelected,
} from '../../../hooks/router/useInbox';
import { useSelectedRoom } from '../../../hooks/router/useSelectedRoom';
import { useSelectedThread } from '../../../hooks/router/useSelectedThread';
import { useRoomThreadNavigation } from '../../../hooks/router/useRoomThreadNavigation';
import { useHomeRooms } from './useHomeRooms';
import { useDirectRooms } from '../direct/useDirectRooms';
import { useRooms } from '../../../hooks/useRooms';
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
import { PageNav, PageNavHeader, PageNavContent } from '../../../components/page';
import { useRoomsUnread } from '../../../state/hooks/unread';
import { useClosedNavCategoriesAtom } from '../../../state/hooks/closedNavCategories';
import { stopPropagation } from '../../../utils/keyboard';
import {
  RoomsNotificationPreferences,
  getRoomNotificationMode,
  shouldShowRoomWhenSectionCollapsed,
  shouldHideRoomActivityOutsideRoom,
  useRoomsNotificationPreferencesContext,
} from '../../../hooks/useRoomsNotificationPreferences';
import { usePinnedRoomIds, usePinnedRooms } from '../../../hooks/usePinnedRooms';
import { PopOut } from '../../../components/popout';
import { UnreadBadge } from '../../../components/unread-badge';

/** Everything Home lists: the direct chats and the rooms in no space. */
const useHomeListedRooms = (): string[] => {
  const rooms = useHomeRooms();
  const directs = useDirectRooms();
  return useMemo(() => [...directs, ...rooms], [directs, rooms]);
};

type HomeMenuProps = {
  requestClose: () => void;
};
const HomeMenu = forwardRef<HTMLDivElement, HomeMenuProps>(({ requestClose }, ref) => {
  const listed = useHomeListedRooms();
  const unread = useRoomsUnread(listed, roomToUnreadAtom);

  return (
    <Menu ref={ref} style={{ maxWidth: toRem(160), width: '100vw' }}>
      <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
        <MarkAsReadMenuItem
          roomIds={listed}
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
    <NavItem variant="Background" radii="400" aria-selected={selected}>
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
 * One row for every invite, with their count, as the old Inbox had: the
 * invites page sorts them into people the user knows, strangers and likely
 * spam before any name is shown.
 */
function InvitesNavItem() {
  const selected = useInboxInvitesSelected();
  const inviteCount = useAtomValue(allInvitesAtom).length;
  if (inviteCount === 0 && !selected) return null;

  return (
    <NavItem variant="Background" radii="400" highlight={inviteCount > 0} aria-selected={selected}>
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
            {inviteCount > 0 && <UnreadBadge highlight count={inviteCount} />}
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
  const navigate = useNavigate();
  const createSelected = useHomeCreateSelected();
  const [anchor, setAnchor] = useState<RectCords>();
  const [openPrompt, prompt] = useJoinAddressPrompt(getHomeRoomPath);
  return (
    <>
      <SectionAdd
        label="Add a room"
        pressed={!!anchor || createSelected}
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
                    setAnchor(undefined);
                    navigate(getHomeCreatePath());
                  }}
                >
                  <Text size="T300">Create Room</Text>
                </MenuItem>
                <MenuItem
                  size="300"
                  radii="300"
                  before={<Icon size="100" src={Icons.Link} />}
                  onClick={() => {
                    setAnchor(undefined);
                    // On a phone the menu is a drawer whose history entry is
                    // taken back as it closes: open the prompt after that, or
                    // the Back would close the prompt instead.
                    setTimeout(openPrompt, 100);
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

type VirtualRoomListProps = {
  roomIds: string[];
  virtualizer: Virtualizer<HTMLDivElement, Element>;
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
  selectedRoomId,
  isDirect,
  getLinkPath,
  notificationPreferences,
}: VirtualRoomListProps) {
  return (
    <div style={{ position: 'relative', height: virtualizer.getTotalSize() }}>
      {virtualizer.getVirtualItems().map((vItem) => {
        const roomId = roomIds[vItem.index];
        const direct = isDirect(roomId);
        return (
          <VirtualTile virtualItem={vItem} key={vItem.index} ref={virtualizer.measureElement}>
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
  useNavToActivePathMapper('home');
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
  const noRoomToDisplay = rooms.length === 0 && directs.length === 0 && inviteCount === 0;
  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());

  const directSet = useMemo(() => new Set(directs), [directs]);
  const isDirect = (roomId: string) => directSet.has(roomId);
  const getLinkPath = (roomId: string) => getHomeRoomPath(aliasOrRoomId(roomLookup, roomId));

  const orderedDirects = useMemo(
    () => Array.from(directs).sort(byActivity(roomLookup)),
    [roomLookup, directs]
  );
  const orderedRooms = useMemo(
    () =>
      Array.from(rooms).sort(
        closedCategories.has(ROOMS_CATEGORY_ID) ? byActivity(roomLookup) : byName(roomLookup)
      ),
    [roomLookup, rooms, closedCategories]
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
    () => pinnedRoomIds.filter((roomId) => directSet.has(roomId) || rooms.includes(roomId)),
    [pinnedRoomIds, directSet, rooms]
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

  const virtualOptions = {
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 38,
    overscan: 10,
  };
  const peopleVirtualizer = useVirtualizer({ count: sortedDirects.length, ...virtualOptions });
  const roomVirtualizer = useVirtualizer({ count: sortedRooms.length, ...virtualOptions });
  const mutedVirtualizer = useVirtualizer({ count: visibleMutedRooms.length, ...virtualOptions });

  const handleCategoryClick = useCategoryHandler(setClosedCategories, (categoryId) =>
    closedCategories.has(categoryId)
  );
  const { openThread } = useRoomThreadNavigation();
  const threadRoomId =
    selectedRoomId && (directSet.has(selectedRoomId) || rooms.includes(selectedRoomId))
      ? selectedRoomId
      : undefined;

  return (
    <PageNav>
      <HomeHeader />
      <PageNavContent scrollRef={scrollRef} data-testid="home-room-list">
        <Box direction="Column" gap="300">
          <NavCategory>
            <NotificationsNavItem />
            <InvitesNavItem />
          </NavCategory>
          {noRoomToDisplay ? (
            <HomeEmpty />
          ) : (
            <>
              <PinnedRoomsCategory
                allPinnedRoomIds={pinnedRoomIds}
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
