import React, { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { Avatar, Box, config, Icon, IconButton, Icons, IconSrc, MenuItem, Text } from 'folds';
import { PageNav, PageNavContent, PageNavHeader, SettingsPageRoot } from '../../components/page';
import { useSettingsNavigation } from '../../hooks/useSettingsNavigation';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { mDirectAtom } from '../../state/mDirectList';
import { roomAvatarMxc } from '../../state/rooms';
import { useSettingsRoom } from '../common-settings/settingsRoom';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { SpaceSettingsPage } from '../../state/spaceSettings';
import { MembersDrawer } from '../room/MembersDrawer';
import { General } from './general';
import { Permissions } from './permissions';
import { EmojisStickers } from '../common-settings/emojis-stickers';
import { RoomDeveloperTools } from '../common-settings/developer-tools';

type SpaceSettingsMenuItem = {
  page: SpaceSettingsPage;
  name: string;
  icon: IconSrc;
};

const useSpaceSettingsMenuItems = (): SpaceSettingsMenuItem[] =>
  useMemo(
    () => [
      {
        page: SpaceSettingsPage.GeneralPage,
        name: 'General',
        icon: Icons.Setting,
      },
      {
        page: SpaceSettingsPage.MembersPage,
        name: 'Members',
        icon: Icons.User,
      },
      {
        page: SpaceSettingsPage.PermissionsPage,
        name: 'Permissions',
        icon: Icons.Lock,
      },
      {
        page: SpaceSettingsPage.EmojisStickersPage,
        name: 'Emojis & Stickers',
        icon: Icons.Smile,
      },
      {
        page: SpaceSettingsPage.DeveloperToolsPage,
        name: 'Developer Tools',
        icon: Icons.Terminal,
      },
    ],
    []
  );

type SpaceSettingsProps = {
  initialPage?: SpaceSettingsPage;
  requestClose: () => void;
};
export function SpaceSettings({ initialPage, requestClose }: SpaceSettingsProps) {
  const { roomId, summary } = useSettingsRoom();
  const mDirects = useAtomValue(mDirectAtom);

  const avatarUrl = roomAvatarMxc(summary, mDirects.has(roomId));
  const roomName = summary.name;

  const screenSize = useScreenSizeContext();
  const menuItems = useSpaceSettingsMenuItems();
  const { activePage, pageOpen, setPageOpen, selectPage, handlePageRequestClose } =
    useSettingsNavigation<SpaceSettingsPage>({
      initialPage,
      defaultPage: SpaceSettingsPage.GeneralPage,
      mobile: screenSize === ScreenSize.Mobile,
      scope: 'space-settings',
      requestClose,
    });

  return (
    <SettingsPageRoot
      pageOpen={pageOpen}
      hasPage={activePage !== undefined}
      onPageOpenChange={setPageOpen}
      nav={
        <PageNav size="300">
          <PageNavHeader outlined={false}>
            <Box grow="Yes" gap="200">
              <Avatar size="200" radii="300">
                <RoomAvatar
                  roomId={roomId}
                  src={avatarUrl}
                  alt={roomName}
                  renderFallback={() => (
                    <RoomIcon
                      size="50"
                      joinRule={summary.joinRule ?? 'invite'}
                      roomType={summary.roomType}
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
                <IconButton onClick={requestClose} variant="Background" aria-label="Close">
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
                    onClick={() => selectPage(item.page)}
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
      {activePage === SpaceSettingsPage.GeneralPage && (
        <General requestClose={handlePageRequestClose} dismissSettings={requestClose} />
      )}
      {activePage === SpaceSettingsPage.MembersPage && (
        <MembersDrawer roomId={roomId} onClose={handlePageRequestClose} fill />
      )}
      {activePage === SpaceSettingsPage.PermissionsPage && (
        <Permissions requestClose={handlePageRequestClose} />
      )}
      {activePage === SpaceSettingsPage.EmojisStickersPage && (
        <EmojisStickers requestClose={handlePageRequestClose} />
      )}
      {activePage === SpaceSettingsPage.DeveloperToolsPage && (
        <RoomDeveloperTools key={roomId} requestClose={handlePageRequestClose} />
      )}
    </SettingsPageRoot>
  );
}
