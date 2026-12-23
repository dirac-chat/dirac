import React, { ReactNode, useMemo } from 'react';
import { Button, Icon, IconSrc, Icons, Text } from 'folds';
import { useAtomValue } from 'jotai';
import { useMatch, useNavigate } from 'react-router-dom';
import { FindRoomBar } from '../../../components/find-room-bar/FindRoomBar';
import { MarkAsReadMenuItem } from '../../../components/MarkAsReadMenuItem';
import { NavCategory, NavMenuButton, NavMenuGroup } from '../../../components/nav';
import { PageNav, PageNavContent, PageNavHeader } from '../../../components/page';
import { UnreadBadge, UnreadWords, unreadWords } from '../../../components/unread-badge';
import { ExploreEntry } from '../../../features/explore-rooms/ExploreEntry';
import {
  AddRoomButton,
  ListEntry,
  NewChatButton,
  RoomList,
  useJoinAddressPrompt,
} from '../../../features/room-nav';
import { Empty } from '../../../features/room-nav/RoomList.css';
import {
  useInboxInvitesSelected,
  useInboxNotificationsSelected,
} from '../../../hooks/router/useInbox';
import { usePinnedRoomIds } from '../../../hooks/usePinnedRooms';
import { useRememberPlace } from '../../../hooks/useRememberPlace';
import { useRoomList, useRooms } from '../../../hooks/useRooms';
import {
  getRoomNotificationMode,
  useRoomsNotificationPreferencesContext,
} from '../../../hooks/useRoomsNotificationPreferences';
import { useOpenCreateBox } from '../../../state/createBox';
import { navCategoryId } from '../../../state/closedNavCategories';
import { useRoomsUnread } from '../../../state/hooks/unread';
import { allInvitesAtom } from '../../../state/room-list/inviteList';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { aliasOrRoomId, byActivity, byName } from '../../../state/rooms';
import { waysToBeginAtom } from '../../../state/waysToBegin';
import {
  getHomeInvitesPath,
  getHomeNewChatPath,
  getHomeNotificationsPath,
  getHomePath,
  getHomeRoomPath,
  getHomeSearchPath,
} from '../../pathUtils';
import { useHomeSections } from './useHomeRooms';

function HomeMenu({
  people,
  others,
  close,
}: {
  people: string[];
  others: string[];
  close: () => void;
}) {
  const unread = {
    people: useRoomsUnread(people, roomToUnreadAtom),
    others: useRoomsUnread(others, roomToUnreadAtom),
  };
  return (
    <NavMenuGroup>
      <MarkAsReadMenuItem
        label="Mark People as Read"
        roomIds={people}
        requestClose={close}
        size="300"
        radii="300"
        disabled={!unread.people}
      />
      <MarkAsReadMenuItem
        label="Mark Rooms as Read"
        roomIds={others}
        requestClose={close}
        size="300"
        radii="300"
        disabled={!unread.others}
      />
    </NavMenuGroup>
  );
}

function HomeEntries() {
  const notifications = useInboxNotificationsSelected();
  const invites = useInboxInvitesSelected();
  const search = useMatch({ path: getHomeSearchPath(), end: false }) !== null;
  const count = useAtomValue(allInvitesAtom).length;

  return (
    <NavCategory>
      <ListEntry
        to={getHomeNotificationsPath()}
        icon={Icons.Bell}
        name="Notifications"
        selected={notifications}
      />
      <ListEntry
        to={getHomeInvitesPath()}
        icon={Icons.Mail}
        name="Invites"
        selected={invites}
        highlight={count > 0}
        data-testid="home-invites"
      >
        {count > 0 && (
          <>
            <UnreadWords>
              {unreadWords({ total: count, highlight: count, invites: count })}
            </UnreadWords>
            <UnreadBadge highlight count={count} />
          </>
        )}
      </ListEntry>
      <ListEntry
        to={getHomeSearchPath()}
        icon={Icons.MessageSearch}
        name="Message Search"
        selected={search}
      />
      <ExploreEntry />
    </NavCategory>
  );
}

function Way({
  icon,
  onClick,
  children,
}: {
  icon: IconSrc;
  onClick: () => void;
  children: string;
}) {
  return (
    <Button
      type="button"
      size="300"
      variant="Secondary"
      fill="Soft"
      before={<Icon src={icon} size="100" />}
      onClick={onClick}
    >
      <Text as="span" size="B300" truncate>
        {children}
      </Text>
    </Button>
  );
}

function NoRooms() {
  const navigate = useNavigate();
  const create = useOpenCreateBox();
  const [join, joinPrompt] = useJoinAddressPrompt(getHomeRoomPath);

  return (
    <div className={Empty}>
      <Text size="H5">No Rooms</Text>
      <Way icon={Icons.Mention} onClick={() => navigate(getHomeNewChatPath())}>
        Direct Message
      </Way>
      <Way icon={Icons.Hash} onClick={() => create({ kind: 'room' })}>
        Create Room
      </Way>
      <Way icon={Icons.Link} onClick={join}>
        Join with Address
      </Way>
      {joinPrompt}
    </div>
  );
}

/** Direct chats and the rooms in no space, sorted into their sections. */
const useSortedRooms = (people: string[], others: string[]) => {
  const rooms = useRooms();
  // The order goes by names and by the last messages, which change in place.
  const all = useRoomList();
  const pinned = usePinnedRoomIds();
  const preferences = useRoomsNotificationPreferencesContext();

  return useMemo(() => {
    const own = new Set([...people, ...others]);
    const pinnedRooms = all.length > 0 ? pinned.filter((roomId) => own.has(roomId)) : [];
    const onTop = new Set(pinnedRooms);
    const isMuted = (roomId: string) => getRoomNotificationMode(preferences, roomId) === 'muted';
    const [chats, byTheirName] = [
      people.filter((roomId) => !onTop.has(roomId)).sort(byActivity(rooms)),
      others.filter((roomId) => !onTop.has(roomId)).sort(byName(rooms)),
    ];
    return {
      pinned: pinnedRooms,
      people: chats.filter((roomId) => !isMuted(roomId)),
      others: byTheirName.filter((roomId) => !isMuted(roomId)),
      muted: [...chats, ...byTheirName].filter(isMuted),
    };
  }, [rooms, all, people, others, pinned, preferences]);
};

/** Home's list: its pages, all direct chats, and the rooms that are in no space. */
export function Home() {
  const rooms = useRooms();
  const { people, others } = useHomeSections();
  const sorted = useSortedRooms(people, others);
  const invited = useAtomValue(allInvitesAtom).length > 0;
  const offeredBeside = useAtomValue(waysToBeginAtom);
  // Explore Rooms and the way into a space have this list too, as a guest.
  useRememberPlace(useMatch({ path: getHomePath(), end: false }) ? 'home' : undefined);

  let content: ReactNode;
  if (people.length + others.length === 0 && (offeredBeside || !invited)) {
    content = (
      <PageNavContent data-testid="home-room-list">
        <HomeEntries />
        {offeredBeside ? (
          <div className={Empty}>
            <Text size="T300" priority="300">
              No rooms yet
            </Text>
          </div>
        ) : (
          <NoRooms />
        )}
      </PageNavContent>
    );
  } else {
    const muted = { id: navCategoryId('home', 'muted'), name: 'Muted', roomIds: sorted.muted };
    content = (
      <RoomList
        data-testid="home-room-list"
        listId="home"
        pinnedRoomIds={sorted.pinned}
        sections={[
          {
            id: navCategoryId('direct', 'direct'),
            name: 'People',
            roomIds: sorted.people,
            action: <NewChatButton />,
          },
          {
            id: navCategoryId('home', 'room'),
            name: 'Rooms',
            roomIds: sorted.others,
            action: <AddRoomButton />,
          },
          ...(sorted.muted.length > 0 ? [muted] : []),
        ]}
        linkPathOf={(roomId) => getHomeRoomPath(aliasOrRoomId(rooms, roomId))}
      >
        <HomeEntries />
      </RoomList>
    );
  }

  return (
    <PageNav>
      <PageNavHeader outlined={false}>
        <Text size="H4" truncate style={{ flexGrow: 1 }}>
          Home
        </Text>
        <NavMenuButton
          label="Home options"
          icon={Icons.VerticalDots}
          menu={(close) => <HomeMenu people={people} others={others} close={close} />}
        />
      </PageNavHeader>
      <FindRoomBar />
      {content}
    </PageNav>
  );
}
