import React, { ReactNode, useMemo } from 'react';
import { Button, Icon, Icons, Text, config } from 'folds';
import { useAtomValue } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { FindRoomBar } from '../../../components/find-room-bar/FindRoomBar';
import { MarkAsReadMenuItem } from '../../../components/MarkAsReadMenuItem';
import { NavCategory, NavMenuButton, NavMenuGroup } from '../../../components/nav';
import { PageNav, PageNavHeader } from '../../../components/page';
import { UnreadBadge, unreadWords } from '../../../components/unread-badge';
import { ExploreEntry } from '../../../features/explore-rooms/ExploreEntry';
import {
  AddRoomButton,
  ListEntry,
  NewChatButton,
  RoomList,
  RoomListSection,
  useJoinAddressPrompt,
} from '../../../features/room-nav';
import { Empty, EmptyWays, EmptyWords } from '../../../features/room-nav/RoomList.css';
import { useHomeSelected } from '../../../hooks/router/useHomeSelected';
import { usePinnedRoomIds } from '../../../hooks/usePinnedRooms';
import { useRememberPlace } from '../../../hooks/useRememberPlace';
import { useRoomList, useRooms } from '../../../hooks/useRooms';
import {
  getRoomNotificationMode,
  useRoomsNotificationPreferencesContext,
} from '../../../hooks/useRoomsNotificationPreferences';
import { useOpenCreateBox } from '../../../state/createBox';
import { navCategoryId } from '../../../state/closedNavCategories';
import { useClosedNavCategoriesAtom } from '../../../state/hooks/closedNavCategories';
import { useRoomsUnread } from '../../../state/hooks/unread';
import { allInvitesAtom } from '../../../state/room-list/inviteList';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { aliasOrRoomId, byActivity, byName } from '../../../state/rooms';
import { waysToBeginAtom } from '../../../state/waysToBegin';
import {
  getHomeInvitesPath,
  getHomeNewChatPath,
  getHomeNotificationsPath,
  getHomeRoomPath,
  getHomeSearchPath,
} from '../../pathUtils';
import { WarmInviteSenders } from '../inbox/useInvitations';
import { useHomeSections } from './useHomeRooms';

// People is still kept closed under the name it had in the list Direct Messages.
const PEOPLE = navCategoryId('direct', 'direct');
const ROOMS = navCategoryId('home', 'room');
const MUTED = navCategoryId('home', 'muted');

type MarkReadProps = { label: string; roomIds: string[]; close: () => void };
function MarkRead({ label, roomIds, close }: MarkReadProps) {
  const unread = useRoomsUnread(roomIds, roomToUnreadAtom);
  return (
    <MarkAsReadMenuItem
      label={label}
      roomIds={roomIds}
      requestClose={close}
      size="300"
      radii="300"
      aria-disabled={!unread}
    />
  );
}

function HomeEntries() {
  const count = useAtomValue(allInvitesAtom).length;
  const said = unreadWords({ total: count, highlight: count, invites: count });

  return (
    <NavCategory>
      <ListEntry
        to={getHomeNotificationsPath()}
        icon={Icons.MessageUnread}
        name="Notifications"
        data-testid="home-notifications"
      />
      <ListEntry
        to={getHomeInvitesPath()}
        icon={Icons.Mail}
        name="Invites"
        highlight={count > 0}
        data-testid="home-invites"
      >
        {count > 0 && <UnreadBadge highlight count={count} label={said} />}
      </ListEntry>
      <ListEntry
        to={getHomeSearchPath()}
        icon={Icons.MessageSearch}
        name="Message Search"
        data-testid="home-message-search"
      />
      <ExploreEntry />
    </NavCategory>
  );
}

/** What stands in the list of an account that is in no room, with the ways into one. */
function NoRooms() {
  const navigate = useNavigate();
  const create = useOpenCreateBox();
  const [join, joinPrompt] = useJoinAddressPrompt(getHomeRoomPath);
  const way = (name: string, onClick: () => void, fill?: 'Soft') => (
    <Button type="button" size="300" variant="Secondary" fill={fill} onClick={onClick}>
      <Text as="span" size="B300" truncate>
        {name}
      </Text>
    </Button>
  );

  return (
    <div className={Empty}>
      <Icon src={Icons.Hash} size="600" style={{ alignSelf: 'center' }} />
      <div className={EmptyWords}>
        <Text size="H5">No Rooms</Text>
        <Text size="T300">You do not have any rooms or direct messages yet.</Text>
      </div>
      <div className={EmptyWays}>
        {way('Direct Message', () => navigate(getHomeNewChatPath()))}
        {way('Create Room', () => create({ kind: 'room' }))}
        {way('Join with an address', join, 'Soft')}
      </div>
      {joinPrompt}
    </div>
  );
}

/**
 * Direct chats and the rooms in no space, sorted into their sections: chats by
 * who wrote last, rooms by their names, or while their section is closed by
 * who wrote last too. The muted ones keep that order.
 */
const useSortedRooms = (people: string[], others: string[]) => {
  const rooms = useRooms();
  // Names and the last messages change in place, and with them the order.
  const all = useRoomList();
  const pinned = usePinnedRoomIds();
  const preferences = useRoomsNotificationPreferencesContext();
  const roomsClosed = useAtomValue(useClosedNavCategoriesAtom()).has(ROOMS);

  return useMemo(() => {
    const own = new Set([...people, ...others]);
    const pinnedRooms = all.length > 0 ? pinned.filter((roomId) => own.has(roomId)) : [];
    const onTop = new Set(pinnedRooms);
    const isMuted = (roomId: string) => getRoomNotificationMode(preferences, roomId) === 'muted';
    const isHeard = (roomId: string) => !isMuted(roomId);
    const below = (roomIds: string[]) => roomIds.filter((roomId) => !onTop.has(roomId));

    const latestFirst = byActivity(rooms);
    const chats = below(people).sort(latestFirst);
    const rest = below(others).sort(roomsClosed ? latestFirst : byName(rooms));
    return {
      pinned: pinnedRooms,
      people: chats.filter(isHeard),
      others: rest.filter(isHeard),
      muted: [...chats, ...rest].filter(isMuted),
    };
  }, [rooms, all, people, others, pinned, preferences, roomsClosed]);
};

/** Home's list: its pages, all direct chats, and the rooms that are in no space. */
export function Home() {
  const rooms = useRooms();
  const { people, others } = useHomeSections();
  const sorted = useSortedRooms(people, others);
  const invited = useAtomValue(allInvitesAtom).length > 0;
  const offeredBeside = useAtomValue(waysToBeginAtom);
  // The way into a space has this list too on a phone, as a guest.
  useRememberPlace(useHomeSelected() ? 'home' : undefined);

  let empty: ReactNode;
  if (people.length + others.length === 0) {
    if (offeredBeside) {
      empty = (
        <Text size="T300" priority="300" align="Center" style={{ padding: config.space.S400 }}>
          No rooms yet
        </Text>
      );
    } else if (!invited) empty = <NoRooms />;
  }

  const sections: RoomListSection[] = [
    { id: PEOPLE, name: 'People', roomIds: sorted.people, action: <NewChatButton /> },
    { id: ROOMS, name: 'Rooms', roomIds: sorted.others, action: <AddRoomButton /> },
  ];
  if (sorted.muted.length > 0) {
    sections.push({ id: MUTED, name: 'Muted', roomIds: sorted.muted, quiet: true });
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
          width={220}
          menu={(close) => (
            <NavMenuGroup>
              <MarkRead label="Mark Direct Chats as Read" roomIds={people} close={close} />
              <MarkRead label="Mark Rooms as Read" roomIds={others} close={close} />
            </NavMenuGroup>
          )}
        />
      </PageNavHeader>
      <FindRoomBar />
      <WarmInviteSenders />
      <RoomList
        data-testid="home-room-list"
        listId="home"
        empty={empty}
        pinnedRoomIds={sorted.pinned}
        sections={sections}
        linkPathOf={(roomId) => getHomeRoomPath(aliasOrRoomId(rooms, roomId))}
        hasThreadsOf={(roomId) => people.includes(roomId) || others.includes(roomId)}
      >
        <HomeEntries />
      </RoomList>
    </PageNav>
  );
}
