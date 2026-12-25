import React, { useCallback, useMemo, useState } from 'react';
import { Button, Icon, Icons, Line, Spinner, Text, color, config } from 'folds';
import { useAtomValue } from 'jotai';
import { useCommand } from '../../../../backend/hooks';
import type { RoomSummary } from '../../../../backend/protocol.gen';
import { FindRoomBar } from '../../../components/find-room-bar/FindRoomBar';
import { LeavePrompt } from '../../../components/leave-prompt';
import { MarkAsReadMenuItem } from '../../../components/MarkAsReadMenuItem';
import { NavCategory, NavMenuButton, NavMenuGroup, NavMenuItem } from '../../../components/nav';
import { PageNav, PageNavHeader } from '../../../components/page';
import { InvitePeople } from '../../../features/invite-people';
import { useOpenSettings } from '../../../features/preferences/useSettingsPlace';
import { ListEntry, RoomList, RoomListSection } from '../../../features/room-nav';
import { BrowseRoomsIcon } from '../../../features/space-rooms/BrowseRoomsIcon';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useCopyRoomLink } from '../../../hooks/useCopyRoomLink';
import { usePinnedRoomIds } from '../../../hooks/usePinnedRooms';
import { useRememberPlace } from '../../../hooks/useRememberPlace';
import { useOwnPermissions, useRoomDetails } from '../../../hooks/useRoomDetails';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { useRoomList, useRoomSummary, useRooms } from '../../../hooks/useRooms';
import {
  getRoomNotificationMode,
  useRoomsNotificationPreferencesContext,
} from '../../../hooks/useRoomsNotificationPreferences';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useJoinedSpaceHierarchy, useSpaceId } from '../../../hooks/useSpaceRooms';
import { navCategoryId } from '../../../state/closedNavCategories';
import { useClosedNavCategoriesAtom } from '../../../state/hooks/closedNavCategories';
import { useRecursiveChildScope, useSpaceChildren } from '../../../state/hooks/roomSelectors';
import { useRoomsUnread } from '../../../state/hooks/unread';
import { useSetting } from '../../../state/preferences';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { roomToParentsAtom } from '../../../state/room/roomToParents';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { aliasOrRoomId, byActivity, isChatRoom } from '../../../state/rooms';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import { BreakWord } from '../../../styles/Text.css';
import { JoinRule } from '../../../../types/matrix/room';
import { getSpaceLobbyPath, getSpaceRoomPath, getSpaceSearchPath } from '../../pathUtils';
import { Home } from '../home';

function SpaceMenu({ spaceId, close }: { spaceId: string; close: () => void }) {
  const rooms = useRooms();
  const { navigateRoom } = useRoomNavigate();
  const [developerTools] = useSetting('developerTools');
  const roomIds = useSpaceChildren(
    allRoomsAtom,
    spaceId,
    useRecursiveChildScope(rooms, useAtomValue(roomToParentsAtom))
  );
  const unread = useRoomsUnread(roomIds, roomToUnreadAtom);
  const canInvite = useOwnPermissions(useRoomDetails(spaceId)).action('invite');
  const copyLink = useCopyRoomLink('space');
  const openSettings = useOpenSettings();
  const [asked, setAsked] = useState<'invite' | 'leave'>();
  const thenClose = (act: () => void) => () => {
    act();
    close();
  };

  return (
    <>
      <NavMenuGroup>
        <MarkAsReadMenuItem
          roomIds={roomIds}
          requestClose={close}
          size="300"
          radii="300"
          disabled={!unread}
        />
      </NavMenuGroup>
      <Line variant="Surface" size="300" />
      <NavMenuGroup>
        <NavMenuItem
          icon={Icons.UserPlus}
          variant="Primary"
          fill="None"
          aria-pressed={asked === 'invite'}
          disabled={!canInvite}
          onClick={() => setAsked('invite')}
        >
          Invite
        </NavMenuItem>
        <NavMenuItem icon={Icons.Link} onClick={thenClose(() => copyLink(spaceId))}>
          Copy Link
        </NavMenuItem>
        <NavMenuItem
          icon={Icons.Setting}
          onClick={thenClose(() => openSettings({ room: spaceId }))}
        >
          Space Settings
        </NavMenuItem>
        {developerTools && (
          <NavMenuItem icon={Icons.Terminal} onClick={thenClose(() => navigateRoom(spaceId))}>
            Event Timeline
          </NavMenuItem>
        )}
      </NavMenuGroup>
      <Line variant="Surface" size="300" />
      <NavMenuGroup>
        <NavMenuItem
          icon={Icons.ArrowGoLeft}
          variant="Critical"
          fill="None"
          aria-pressed={asked === 'leave'}
          onClick={() => setAsked('leave')}
        >
          Leave Space
        </NavMenuItem>
      </NavMenuGroup>
      {asked === 'invite' && (
        <InvitePeople roomId={spaceId} requestClose={() => setAsked(undefined)} />
      )}
      {asked === 'leave' && (
        <LeavePrompt roomId={spaceId} onDone={close} onCancel={() => setAsked(undefined)} />
      )}
    </>
  );
}

/** Tells that another space has taken the place of this one, and leads there. */
function SpaceUpgraded({ spaceId, successor }: { spaceId: string; successor: string }) {
  const command = useCommand();
  const { navigateSpace } = useRoomNavigate();
  const known = useRoomSummary(successor);
  const [state, join] = useAsyncCallback(
    useCallback(async () => {
      // The servers of the old space are the ones that know the new one.
      const via = await command('room.via', { roomId: spaceId }).catch(() => [] as string[]);
      return command('room.join', { idOrAlias: successor, via });
    }, [command, spaceId, successor])
  );
  const joining = state.status === AsyncStatus.Loading;
  const joined = known?.membership === 'joined' || state.status === AsyncStatus.Success;

  return (
    <div
      className={ContainerColor({ variant: 'Surface' })}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: config.space.S300,
        padding: config.space.S200,
        borderWidth: config.borderWidth.B300,
        borderRadius: config.radii.R400,
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: config.space.S100 }}>
        <Text size="L400">Space Upgraded</Text>
        <Text size="T200">This space has been replaced and is no longer active.</Text>
        {state.status === AsyncStatus.Error && (
          <Text size="T200" className={BreakWord} style={{ color: color.Critical.Main }}>
            {(state.error as Error | undefined)?.message ?? 'Failed to join replacement space!'}
          </Text>
        )}
      </div>
      <Button
        type="button"
        size="300"
        radii="300"
        variant={joined ? 'Success' : 'Primary'}
        fill="Solid"
        disabled={joining}
        before={joining && <Spinner size="100" variant="Primary" fill="Solid" />}
        onClick={() => {
          if (joined) navigateSpace(successor);
          else join().catch(() => undefined);
        }}
      >
        <Text size="B300">{joined ? 'Open New Space' : 'Join New Space'}</Text>
      </Button>
    </div>
  );
}

/**
 * The rooms of the space and of all spaces in it, those pinned and those muted
 * taken out into sections of their own. They have the order the space gives
 * them, or while their section is closed, that of who wrote last.
 */
const useSpaceSections = (spaceId: string) => {
  const rooms = useRooms();
  // Names and the last messages change in place, and with them the order.
  const all = useRoomList();
  const pinned = usePinnedRoomIds();
  const preferences = useRoomsNotificationPreferencesContext();
  const closed = useAtomValue(useClosedNavCategoriesAtom());
  const items = useJoinedSpaceHierarchy(
    spaceId,
    useCallback(() => false, []),
    useCallback(() => false, [])
  );

  return useMemo(() => {
    // A room can be in several of the spaces.
    const inSpace = new Set(items.flatMap(({ roomId, space }) => (space ? [] : [roomId])));
    const pinnedRooms = all.length > 0 ? pinned.filter((roomId) => inSpace.has(roomId)) : [];
    const onTop = new Set(pinnedRooms);

    const sections: RoomListSection[] = [];
    items.forEach(({ roomId, space }) => {
      if (space) {
        const name = roomId === spaceId ? 'Rooms' : rooms.get(roomId)?.name ?? roomId;
        const id = navCategoryId(spaceId, roomId);
        sections.push({ id, name, roomIds: [], apart: sections.length > 0 });
      } else if (!onTop.has(roomId)) sections[sections.length - 1]?.roomIds.push(roomId);
    });
    sections
      .filter(({ id }) => closed.has(id))
      .forEach(({ roomIds }) => roomIds.sort(byActivity(rooms)));

    const isMuted = (roomId: string) => getRoomNotificationMode(preferences, roomId) === 'muted';
    const muted = new Set(sections.flatMap(({ roomIds }) => roomIds.filter(isMuted)));
    const heard = sections.map((section) => ({
      ...section,
      roomIds: section.roomIds.filter((roomId) => !muted.has(roomId)),
    }));
    if (muted.size > 0) {
      const id = navCategoryId(spaceId, 'muted');
      heard.push({ id, name: 'Muted', roomIds: [...muted], quiet: true });
    }
    return { pinned: pinnedRooms, sections: heard };
  }, [spaceId, rooms, all, pinned, preferences, closed, items]);
};

function SpaceList({ space }: { space: RoomSummary }) {
  const { roomId: spaceId } = space;
  const rooms = useRooms();
  const { pinned, sections } = useSpaceSections(spaceId);
  const spaceIdOrAlias = aliasOrRoomId(rooms, spaceId);
  useRememberPlace(spaceId);

  return (
    <PageNav>
      <PageNavHeader outlined={false}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: config.space.S100,
            flexGrow: 1,
            minWidth: 0,
            marginRight: config.space.S300,
          }}
        >
          <Text size="H4" truncate>
            {space.name || spaceId}
          </Text>
          {space.joinRule !== JoinRule.Public && <Icon src={Icons.Lock} size="50" />}
        </div>
        <NavMenuButton
          key={spaceId}
          label="Space options"
          icon={Icons.VerticalDots}
          width={160}
          menu={(close) => <SpaceMenu spaceId={spaceId} close={close} />}
        />
      </PageNavHeader>
      <FindRoomBar />
      <RoomList
        data-testid="space-room-list"
        listId={spaceId}
        pinnedRoomIds={pinned}
        sections={sections}
        linkPathOf={(roomId) => getSpaceRoomPath(spaceIdOrAlias, aliasOrRoomId(rooms, roomId))}
        hasThreadsOf={(roomId) => isChatRoom(rooms.get(roomId))}
      >
        {space.tombstoned && space.successor && (
          <SpaceUpgraded spaceId={spaceId} successor={space.successor} />
        )}
        <NavCategory>
          <ListEntry
            to={getSpaceLobbyPath(spaceIdOrAlias)}
            icon={BrowseRoomsIcon}
            name="Browse Rooms"
          />
          <ListEntry
            to={getSpaceSearchPath(spaceIdOrAlias)}
            icon={Icons.MessageSearch}
            name="Message Search"
          />
        </NavCategory>
      </RoomList>
    </PageNav>
  );
}

/** The list of the space that is open: one list, whichever space that is. */
export function Space() {
  const spaceId = useSpaceId();
  const space = useRoomSummary(spaceId);
  const phone = useScreenSizeContext() === ScreenSize.Mobile;

  // Left just now: the room that is open is on its way to another list. On a
  // phone, where a page always lies over one, that is Home's until then.
  if (space?.membership !== 'joined') return phone ? <Home /> : null;
  return <SpaceList space={space} />;
}
