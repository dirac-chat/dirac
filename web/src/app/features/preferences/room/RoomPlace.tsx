import React, { ReactNode, useEffect, useRef } from 'react';
import { Box, Icon, IconButton, IconSrc, Icons, Scroll, Text, toRem } from 'folds';
import type { AccountSummary, RoomSummary } from '../../../../backend/protocol.gen';
import { useAccount, useStreamStatus } from '../../../../backend/hooks';
import { PageNav, PageNavHeader } from '../../../components/page';
import { useRoomSummary } from '../../../hooks/useRooms';
import type { PowerLevelActions } from '../../../hooks/usePowerLevels';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import type { OwnPermissions } from '../../../hooks/useRoomDetails';
import { nameOf } from '../../../pages/client/sidebar/AccountRail';
import { StateEvent } from '../../../../types/matrix/room';
import { AsWithLists } from '../As';
import { SettingsColumns } from '../SettingsColumns';
import type { SettingsAddress } from '../address';
import { RoomPageId, isPage, isRoomPage } from '../catalogue';
import { AccountFace, RoomFace } from '../faces';
import { MenuEntry, MenuHeading, SettingsPage, Whose } from '../frame';
import { LinksProvider } from '../links';
import { usePlatform } from '../platform';
import { FoundProvider } from '../rows';
import { pageName } from '../names';
import { useSettingsAccount, useSettingsAccounts } from '../useSettingsAccounts';
import { useSettingsPlace } from '../useSettingsPlace';
import { useShownPage } from '../useShownPage';
import { RoomProvider, useRoomAt, useRoomHere } from './room';
import { useRoles } from './useRoles';
import { AccessPage } from './pages/AccessPage';
import { AdvancedPage } from './pages/AdvancedPage';
import { MembersPage } from './pages/MembersPage';
import { MineMediaPage } from './pages/MineMediaPage';
import { MineNotificationsPage } from './pages/MineNotificationsPage';
import { MineRailPage } from './pages/MineRailPage';
import { OverviewPage } from './pages/OverviewPage';
import { PermissionsPage } from './pages/PermissionsPage';
import { RolesPage } from './pages/RolesPage';
import { RoomEmojisPage } from './pages/RoomEmojisPage';
import * as css from '../frame.css';
import * as rows from '../rows.css';
import { RunsOn } from '../../../styles/RunsOn.css';
import { chatPerson } from '../../../state/rooms';

type RoomPage = {
  id: RoomPageId;
  name: string;
  icon: IconSrc;
  /** Only the account's own: nobody else sees or gets it. */
  mine?: boolean;
  /** Where it differs between rooms and spaces. */
  only?: 'room' | 'space';
  /** A page of its own that a row of this other page opens. */
  under?: RoomPageId;
  view: () => ReactNode;
  /** What of it needs a right: the types of the events it sets, and what is done to people. */
  needs?: string[];
  acts?: PowerLevelActions[];
};

const PAGES: RoomPage[] = [
  {
    id: 'mine-notifications',
    name: 'Notifications',
    icon: Icons.Bell,
    mine: true,
    only: 'room',
    view: MineNotificationsPage,
  },
  {
    id: 'mine-media',
    name: 'Media & Search',
    icon: Icons.Photo,
    mine: true,
    only: 'room',
    view: MineMediaPage,
  },
  {
    id: 'mine-rail',
    name: 'Sidebar',
    icon: Icons.Pin,
    mine: true,
    only: 'space',
    view: MineRailPage,
  },
  {
    id: 'overview',
    name: 'Overview',
    icon: Icons.Info,
    view: OverviewPage,
    needs: [StateEvent.RoomAvatar, StateEvent.RoomName, StateEvent.RoomTopic],
  },
  {
    id: 'access',
    name: 'Access',
    icon: Icons.Lock,
    view: AccessPage,
    needs: [
      StateEvent.RoomJoinRules,
      StateEvent.RoomCanonicalAlias,
      StateEvent.RoomHistoryVisibility,
      StateEvent.RoomEncryption,
    ],
  },
  {
    id: 'members',
    name: 'Members',
    icon: Icons.User,
    view: MembersPage,
    needs: [StateEvent.RoomPowerLevels],
    acts: ['kick', 'ban'],
  },
  {
    id: 'permissions',
    name: 'Permissions',
    icon: Icons.ShieldUser,
    view: PermissionsPage,
    needs: [StateEvent.RoomPowerLevels, StateEvent.PowerLevelTags],
  },
  {
    id: 'roles',
    name: 'Roles',
    icon: Icons.ShieldUser,
    under: 'permissions',
    view: RolesPage,
    needs: [StateEvent.PowerLevelTags],
  },
  {
    id: 'emojis',
    name: 'Emojis & Stickers',
    icon: Icons.Smile,
    view: RoomEmojisPage,
    needs: [StateEvent.PoniesRoomEmotes],
  },
  {
    id: 'advanced',
    name: 'Advanced',
    icon: Icons.Setting,
    view: AdvancedPage,
    needs: [StateEvent.RoomTombstone],
  },
];

const pageOf = (id: string | undefined, what: 'room' | 'space'): RoomPage | undefined =>
  PAGES.find((page) => page.id === id && (!page.only || page.only === what));

/** Says who decides what a page has, where the account may not. */
function WhoMayNotice({ page, can }: { page: RoomPage; can: OwnPermissions }) {
  const { details } = useRoomHere();
  const { whoMay } = useRoles();
  const { needs, acts = [] } = page;
  if (!needs || !details) return null;
  if (needs.some((type) => can.stateEvent(type)) || acts.some((action) => can.action(action))) {
    return null;
  }
  return (
    <div className={rows.Notice}>
      <Icon src={Icons.Lock} size="100" />
      <Text size="T300" className={rows.NoticeText}>
        {`Only ${whoMay(needs, acts)} can change this.`}
      </Text>
    </div>
  );
}

function RoomSettings({
  who,
  room,
  several,
  foreign,
  address,
}: {
  who: AccountSummary;
  room: RoomSummary;
  several: boolean;
  foreign: boolean;
  address: SettingsAddress;
}) {
  const place = useSettingsPlace();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const platform = usePlatform();
  const here = useRoomAt(who, room, foreign);
  const { what, can, details } = here;
  const { account, from, pack } = address;
  const { roomId } = room;

  const asked = pageOf(address.page, what)?.id;
  const { page, last } = useShownPage(address, asked, 'overview');
  const shown = pageOf(last, what);

  const openPage = (id: RoomPageId) =>
    (phone ? place.openFromMenu : place.replace)({ room: roomId, account, page: id });
  const entries = (mine: boolean) =>
    PAGES.filter((one) => !!one.mine === mine && !one.under && pageOf(one.id, what)).map((one) => (
      <MenuEntry
        key={one.id}
        icon={one.icon}
        name={one.name}
        selected={!phone && (shown?.under ?? shown?.id) === one.id}
        onClick={() => openPage(one.id)}
      />
    ));

  const face = (
    <RoomFace id={roomId} name={room.name} picture={room.avatarUrl} person={chatPerson(room)} />
  );
  const menu = (
    <PageNav size="400">
      <PageNavHeader outlined={false}>
        <Box grow="Yes" alignItems="Center" gap="300" style={{ minWidth: 0 }}>
          {face}
          <Text as="span" size="H4" truncate>
            {room.name}
          </Text>
        </Box>
        {phone && (
          <IconButton variant="Background" onClick={place.close} aria-label="Close settings">
            <Icon src={Icons.Cross} />
          </IconButton>
        )}
      </PageNavHeader>
      <Box grow="Yes" direction="Column" style={{ minHeight: 0 }} data-settings-menu>
        <Scroll className={RunsOn} variant="Background" size="300" hideTrack visibility="Hover">
          <nav className={css.Menu} aria-label={`Settings of ${room.name}`}>
            <div className={css.Entries}>
              <MenuHeading first>Only for you</MenuHeading>
              {entries(true)}
              <MenuHeading>For everyone</MenuHeading>
              {entries(false)}
            </div>
          </nav>
        </Scroll>
      </Box>
    </PageNav>
  );

  const fromRoom = useRoomSummary(from?.room ?? '');
  let back: { name: string; go: () => void } | undefined;
  if (from) {
    const { page: fromPage } = from;
    let name = fromRoom?.name ?? `the ${what}`;
    if (from.room === roomId) name = pageOf(fromPage, what)?.name ?? name;
    else if (!from.room && fromPage && isPage(fromPage)) name = pageName(fromPage, platform);
    back = { name, go: place.goBack };
  } else if (shown?.under || pack !== undefined) {
    const up = pageOf(shown?.under ?? shown?.id, what);
    if (up) {
      const go = () => place.replace({ room: roomId, account, page: up.id });
      back = { name: up.name, go };
    }
  }

  const View = shown?.view;
  const small = 20;
  return (
    <RoomProvider value={here}>
      <SettingsColumns
        pageOpen={page !== undefined}
        hasPage={shown !== undefined}
        onPageOpenChange={(open) => {
          if (!open) place.toMenu();
          else if (last) openPage(last);
        }}
        menu={menu}
      >
        {shown && View && (
          <FoundProvider value={address.at}>
            <LinksProvider here={{ room: roomId, page: shown.id, account, pack }}>
              <SettingsPage
                key={`${roomId} ${shown.id} ${pack ?? 'none'}`}
                name={shown.name}
                whose={
                  shown.mine ? (
                    <Whose face={<AccountFace who={who} size={small} round={6} />}>
                      {several ? `Only you, as ${nameOf(who)}` : 'Only you'}
                    </Whose>
                  ) : (
                    <Whose
                      face={
                        <RoomFace
                          id={roomId}
                          name={room.name}
                          picture={room.avatarUrl}
                          person={chatPerson(room)}
                          size={small}
                          round={6}
                        />
                      }
                    >
                      Everyone
                    </Whose>
                  )
                }
                back={back}
                onMenu={place.toMenu}
                onClose={place.close}
              >
                <WhoMayNotice page={shown} can={can} />
                {/* What is everyone's shows with who may change it, never as open to all first. */}
                {(shown.mine || details) && <View />}
              </SettingsPage>
            </LinksProvider>
          </FoundProvider>
        )}
      </SettingsColumns>
    </RoomProvider>
  );
}

/** Shows once the account's rooms are known, and goes when it leaves this one. */
function RoomOfAccount({
  roomId,
  ...others
}: {
  roomId: string;
  who: AccountSummary;
  several: boolean;
  foreign: boolean;
  address: SettingsAddress;
}) {
  const { close } = useSettingsPlace();
  const room = useRoomSummary(roomId);
  const status = useStreamStatus('rooms', {}, others.who.account);
  const joined = room?.membership === 'joined';
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !joined) close();
    was.current = joined;
  }, [joined, close]);
  if (room && joined) return <RoomSettings key={roomId} room={room} {...others} />;
  if (status !== 'ready') return null;
  return (
    <Box grow="Yes" direction="Column" alignItems="Center" justifyContent="Center" gap="300">
      <Text size="T400" style={{ padding: toRem(16) }}>
        You are not in this room.
      </Text>
      <IconButton variant="Surface" onClick={close} aria-label="Close settings">
        <Icon src={Icons.Cross} />
      </IconButton>
    </Box>
  );
}

/** The settings of a room or a space: what only the account has there, and what everyone has. */
export function RoomPlace({ address }: { address: SettingsAddress }) {
  const accounts = useSettingsAccounts();
  const who = useSettingsAccount(accounts, address.account);
  const open = useAccount();
  const { room, page } = address;
  if (!who || !room) return null;
  return (
    <AsWithLists key={who.account} who={who}>
      <RoomOfAccount
        who={who}
        several={accounts.length > 1}
        foreign={who.account !== open}
        roomId={room}
        address={page && !isRoomPage(page) ? { ...address, page: undefined } : address}
      />
    </AsWithLists>
  );
}
