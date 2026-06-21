import React, { useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Avatar, Box, config, Icon, IconButton, Icons, IconSrc, MenuItem, Text } from 'folds';
import { JoinRule } from 'matrix-js-sdk';
import { PageNav, PageNavContent, PageNavHeader, SettingsPageRoot } from '../../components/page';
import { useSettingsBackNav } from '../../hooks/useSettingsBackNav';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { mxcUrlToHttp } from '../../utils/matrix';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { useRoomAvatar, useRoomJoinRule, useRoomName } from '../../hooks/useRoomMeta';
import { mDirectAtom } from '../../state/mDirectList';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { General } from './general';
import { Members } from '../common-settings/members';
import { EmojisStickers } from '../common-settings/emojis-stickers';
import { Permissions } from './permissions';
import { RoomSettingsPage } from '../../state/roomSettings';
import { useRoom } from '../../hooks/useRoom';
import { DeveloperTools } from '../common-settings/developer-tools';
import { SearchIndex } from './search-index';

type RoomSettingsMenuItem = {
  page: RoomSettingsPage;
  name: string;
  icon: IconSrc;
};

const useRoomSettingsMenuItems = (encrypted: boolean): RoomSettingsMenuItem[] =>
  useMemo(
    () => [
      {
        page: RoomSettingsPage.GeneralPage,
        name: 'General',
        icon: Icons.Setting,
      },
      {
        page: RoomSettingsPage.MembersPage,
        name: 'Members',
        icon: Icons.User,
      },
      {
        page: RoomSettingsPage.PermissionsPage,
        name: 'Permissions',
        icon: Icons.Lock,
      },
      {
        page: RoomSettingsPage.EmojisStickersPage,
        name: 'Emojis & Stickers',
        icon: Icons.Smile,
      },
      ...(encrypted
        ? [
            {
              page: RoomSettingsPage.SearchIndexPage,
              name: 'Search Index',
              icon: Icons.Search,
            },
          ]
        : []),
      {
        page: RoomSettingsPage.DeveloperToolsPage,
        name: 'Developer Tools',
        icon: Icons.Terminal,
      },
    ],
    [encrypted]
  );

type RoomSettingsProps = {
  initialPage?: RoomSettingsPage;
  requestClose: () => void;
};
export function RoomSettings({ initialPage, requestClose }: RoomSettingsProps) {
  const room = useRoom();
  const mx = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const mDirects = useAtomValue(mDirectAtom);

  const roomAvatar = useRoomAvatar(room, mDirects.has(room.roomId));
  const roomName = useRoomName(room);
  const joinRuleContent = useRoomJoinRule(room);

  const avatarUrl = roomAvatar
    ? mxcUrlToHttp(mx, roomAvatar, useAuthentication, 96, 96, 'crop') ?? undefined
    : undefined;

  const screenSize = useScreenSizeContext();
  const menuItems = useRoomSettingsMenuItems(room.hasEncryptionStateEvent());
  const defaultPage = screenSize === ScreenSize.Mobile ? undefined : RoomSettingsPage.GeneralPage;
  const initialActivePage =
    initialPage !== undefined && menuItems.some((item) => item.page === initialPage)
      ? initialPage
      : defaultPage;
  const [activePage, setActivePage] = useState<RoomSettingsPage | undefined>(initialActivePage);

  const handlePageRequestClose = () => {
    if (screenSize === ScreenSize.Mobile) {
      setActivePage(undefined);
      return;
    }
    requestClose();
  };

  useSettingsBackNav({
    scope: 'room-settings',
    mobile: screenSize === ScreenSize.Mobile,
    pageOpen: activePage !== undefined,
    closeSettings: requestClose,
    backToMenu: () => setActivePage(undefined),
  });

  return (
    <SettingsPageRoot
      pageOpen={activePage !== undefined}
      nav={
        <PageNav size="300">
          <PageNavHeader outlined={false}>
            <Box grow="Yes" gap="200">
              <Avatar size="200" radii="300">
                <RoomAvatar
                  roomId={room.roomId}
                  src={avatarUrl}
                  alt={roomName}
                  renderFallback={() => (
                    <RoomIcon
                      size="50"
                      joinRule={joinRuleContent?.join_rule ?? JoinRule.Invite}
                      roomType={room.getType()}
                      filled
                    />
                  )}
                />
              </Avatar>
              <Text size="H4" truncate>
                {roomName}
              </Text>
            </Box>
            <Box shrink="No">
              {screenSize === ScreenSize.Mobile && (
                <IconButton onClick={requestClose} variant="Background">
                  <Icon src={Icons.Cross} />
                </IconButton>
              )}
            </Box>
          </PageNavHeader>
          <Box grow="Yes" direction="Column">
            <PageNavContent>
              <div style={{ flexGrow: 1 }}>
                {menuItems.map((item) => (
                  <MenuItem
                    key={item.name}
                    variant="Background"
                    radii="400"
                    aria-pressed={activePage === item.page}
                    before={<Icon src={item.icon} size="100" filled={activePage === item.page} />}
                    onClick={() => setActivePage(item.page)}
                  >
                    <Text
                      style={{
                        fontWeight: activePage === item.page ? config.fontWeight.W600 : undefined,
                      }}
                      size="T300"
                      truncate
                    >
                      {item.name}
                    </Text>
                  </MenuItem>
                ))}
              </div>
            </PageNavContent>
          </Box>
        </PageNav>
      }
    >
      {activePage === RoomSettingsPage.GeneralPage && (
        <General requestClose={handlePageRequestClose} />
      )}
      {activePage === RoomSettingsPage.MembersPage && (
        <Members requestClose={handlePageRequestClose} />
      )}
      {activePage === RoomSettingsPage.PermissionsPage && (
        <Permissions requestClose={handlePageRequestClose} />
      )}
      {activePage === RoomSettingsPage.EmojisStickersPage && (
        <EmojisStickers requestClose={handlePageRequestClose} />
      )}
      {activePage === RoomSettingsPage.DeveloperToolsPage && (
        <DeveloperTools requestClose={handlePageRequestClose} />
      )}
      {activePage === RoomSettingsPage.SearchIndexPage && (
        <SearchIndex requestClose={handlePageRequestClose} />
      )}
    </SettingsPageRoot>
  );
}
