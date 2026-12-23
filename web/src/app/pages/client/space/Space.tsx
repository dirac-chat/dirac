import React, { useCallback, useMemo, useState } from 'react';
import { Button, Icon, Icons, Line, Spinner, Text, color, config } from 'folds';
import { useAtomValue } from 'jotai';
import { useMatch } from 'react-router-dom';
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
import { useJoinedSpaceHierarchy, useSpaceId } from '../../../hooks/useSpaceRooms';
import { navCategoryId } from '../../../state/closedNavCategories';
import { useRecursiveChildScope, useSpaceChildren } from '../../../state/hooks/roomSelectors';
import { useRoomsUnread } from '../../../state/hooks/unread';
import { mDirectAtom } from '../../../state/mDirectList';
import { useSetting } from '../../../state/preferences';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { roomToParentsAtom } from '../../../state/room/roomToParents';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { aliasOrRoomId, byActivity, byName } from '../../../state/rooms';
import { JoinRule } from '../../../../types/matrix/room';
import { SPACE_LOBBY_PATH, SPACE_SEARCH_PATH } from '../../paths';
import { getSpaceLobbyPath, getSpaceRoomPath, getSpaceSearchPath } from '../../pathUtils';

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
    close();
    act();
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
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: config.space.S200,
        padding: config.space.S300,
        marginBottom: config.space.S200,
        borderRadius: config.radii.R400,
        backgroundColor: color.SurfaceVariant.Container,
        color: color.SurfaceVariant.OnContainer,
      }}
    >
      <Text size="L400">Space Upgraded</Text>
      {state.status === AsyncStatus.Error && (
        <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
          {(state.error as Error | undefined)?.message ?? 'Failed to join replacement space!'}
        </Text>
      )}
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
 * taken out into sections of their own.
 */
const useSpaceSections = (spaceId: string) => {
  const rooms = useRooms();
  // Names and the last messages change in place, and with them the order.
  const all = useRoomList();
  const pinned = usePinnedRoomIds();
  const directs = useAtomValue(mDirectAtom);
  const preferences = useRoomsNotificationPreferencesContext();
  const items = useJoinedSpaceHierarchy(
    spaceId,
    useCallback(() => false, []),
    useCallback(() => false, [])
  );

  return useMemo(() => {
    const inSpace = new Set(items.flatMap(({ roomId, space }) => (space ? [] : [roomId])));
    const pinnedRooms = pinned.filter((roomId) => inSpace.has(roomId));
    const onTop = new Set(pinnedRooms);
    const isMuted = (roomId: string) =>
      !onTop.has(roomId) && getRoomNotificationMode(preferences, roomId) === 'muted';

    const sections: RoomListSection[] = [];
    let roomIds: string[] = [];
    items.forEach(({ roomId, space }) => {
      if (space) {
        const name = roomId === spaceId ? 'Rooms' : rooms.get(roomId)?.name ?? roomId;
        roomIds = [];
        sections.push({ id: navCategoryId(spaceId, roomId), name, roomIds });
      } else if (!onTop.has(roomId) && !isMuted(roomId)) roomIds.push(roomId);
    });

    const muted = [...inSpace].filter(isMuted);
    if (all.length > 0 && muted.length > 0) {
      sections.push({
        id: navCategoryId(spaceId, 'muted'),
        name: 'Muted',
        roomIds: [
          ...muted.filter((roomId) => directs.has(roomId)).sort(byActivity(rooms)),
          ...muted.filter((roomId) => !directs.has(roomId)).sort(byName(rooms)),
        ],
      });
    }
    return { pinned: pinnedRooms, sections };
  }, [spaceId, rooms, all, pinned, directs, preferences, items]);
};

function SpaceList({ space }: { space: RoomSummary }) {
  const { roomId: spaceId } = space;
  const rooms = useRooms();
  const { pinned, sections } = useSpaceSections(spaceId);
  const spaceIdOrAlias = aliasOrRoomId(rooms, spaceId);
  const browsing = useMatch(SPACE_LOBBY_PATH) !== null;
  const searching = useMatch({ path: SPACE_SEARCH_PATH, end: false }) !== null;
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
          }}
        >
          <Text size="H4" truncate>
            {space.name}
          </Text>
          {space.joinRule !== JoinRule.Public && <Icon src={Icons.Lock} size="50" />}
        </div>
        <NavMenuButton
          label="Space options"
          icon={Icons.VerticalDots}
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
      >
        {space.successor && <SpaceUpgraded spaceId={spaceId} successor={space.successor} />}
        <NavCategory>
          <ListEntry
            to={getSpaceLobbyPath(spaceIdOrAlias)}
            icon={BrowseRoomsIcon}
            name="Browse Rooms"
            selected={browsing}
          />
          <ListEntry
            to={getSpaceSearchPath(spaceIdOrAlias)}
            icon={Icons.MessageSearch}
            name="Message Search"
            selected={searching}
          />
        </NavCategory>
      </RoomList>
    </PageNav>
  );
}

/** The list of the space that is open. Each space's starts at its top. */
export function Space() {
  const spaceId = useSpaceId();
  const space = useRoomSummary(spaceId);

  // Left just now: the room that is open is on its way to another list.
  if (!space) return null;
  return <SpaceList key={spaceId} space={space} />;
}
