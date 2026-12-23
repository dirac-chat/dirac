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
import { MembersDrawer } from '../room/MembersDrawer';
import { General } from './general';
import { Permissions } from './permissions';
import { SearchIndex } from './search-index/SearchIndex';
import { EmojisStickers } from '../common-settings/emojis-stickers';
import { RoomDeveloperTools } from '../common-settings/developer-tools';
import { RoomSettingsPage } from '../../state/roomSettings';

type RoomSettingsMenuItem = {
  page: RoomSettingsPage;
  name: string;
  icon: IconSrc;
};

const useRoomSettingsMenuItems = (encrypted: boolean): RoomSettingsMenuItem[] =>
  useMemo(() => {
    const items: RoomSettingsMenuItem[] = [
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
    ];
    // The homeserver searches rooms that are not encrypted by itself.
    if (encrypted) {
      items.push({
        page: RoomSettingsPage.SearchIndexPage,
        name: 'Search Index',
        icon: Icons.Search,
      });
    }
    items.push({
      page: RoomSettingsPage.DeveloperToolsPage,
      name: 'Developer Tools',
      icon: Icons.Terminal,
    });
    return items;
  }, [encrypted]);

type RoomSettingsProps = {
  initialPage?: RoomSettingsPage;
  requestClose: () => void;
};
export function RoomSettings({ initialPage, requestClose }: RoomSettingsProps) {
  const { roomId, summary } = useSettingsRoom();
  const mDirects = useAtomValue(mDirectAtom);

  const avatarUrl = roomAvatarMxc(summary, mDirects.has(roomId));
  const roomName = summary.name;

  const screenSize = useScreenSizeContext();
  const menuItems = useRoomSettingsMenuItems(summary.encrypted);
  const { activePage, pageOpen, setPageOpen, selectPage, handlePageRequestClose } =
    useSettingsNavigation<RoomSettingsPage>({
      initialPage:
        initialPage !== undefined && menuItems.some((item) => item.page === initialPage)
          ? initialPage
          : undefined,
      defaultPage: RoomSettingsPage.GeneralPage,
      mobile: screenSize === ScreenSize.Mobile,
      scope: 'room-settings',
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
      {activePage === RoomSettingsPage.GeneralPage && (
        <General requestClose={handlePageRequestClose} dismissSettings={requestClose} />
      )}
      {activePage === RoomSettingsPage.MembersPage && (
        <MembersDrawer roomId={roomId} onClose={handlePageRequestClose} fill />
      )}
      {activePage === RoomSettingsPage.PermissionsPage && (
        <Permissions requestClose={handlePageRequestClose} />
      )}
      {activePage === RoomSettingsPage.EmojisStickersPage && (
        <EmojisStickers requestClose={handlePageRequestClose} />
      )}
      {activePage === RoomSettingsPage.SearchIndexPage && (
        <SearchIndex requestClose={handlePageRequestClose} />
      )}
      {activePage === RoomSettingsPage.DeveloperToolsPage && (
        <RoomDeveloperTools key={roomId} requestClose={handlePageRequestClose} />
      )}
    </SettingsPageRoot>
  );
}
