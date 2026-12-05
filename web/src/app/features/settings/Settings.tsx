import React, { useMemo, useRef } from 'react';
import {
  Avatar,
  Box,
  Button,
  config,
  Icon,
  IconButton,
  Icons,
  IconSrc,
  MenuItem,
  Text,
} from 'folds';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { General } from './general';
import { PageNav, PageNavContent, PageNavHeader, SettingsPageRoot } from '../../components/page';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { Account } from './account';
import { getMxIdLocalPart } from '../../utils/matrix';
import { UserAvatar } from '../../components/user-avatar';
import { nameInitials } from '../../utils/common';
import { Desktop } from './desktop';
import { About } from './about';
import { DeveloperTools } from './developer-tools';
import { Messages } from './messages';
import { Notifications } from './notifications';
import { Devices } from './devices/Devices';
import { Search } from './search/Search';
import { EmojisStickers } from './emojis-stickers/EmojisStickers';
import { MediaUploads } from './media-uploads';
import { useAccount, useStreamItem } from '../../../backend/hooks';
import { UseStateProvider } from '../../components/UseStateProvider';
import { stopPropagation } from '../../utils/keyboard';
import { LogoutDialog } from '../../components/LogoutDialog';
import { isDesktopApp } from '../../utils/desktop';
import { useSettingsNavigation } from '../../hooks/useSettingsNavigation';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';

export enum SettingsPages {
  GeneralPage,
  DesktopPage,
  MessagesPage,
  MediaUploadsPage,
  SearchPage,
  EmojisStickersPage,
  AccountPage,
  NotificationPage,
  DevicesPage,
  AboutPage,
  DeveloperToolsPage,
}

type SettingsMenuItem = {
  page: SettingsPages;
  name: string;
  icon: IconSrc;
};

const useSettingsMenuItems = (includeDesktop: boolean): SettingsMenuItem[] =>
  useMemo(
    () =>
      [
        {
          page: SettingsPages.GeneralPage,
          name: 'General',
          icon: Icons.Setting,
        },
        includeDesktop
          ? {
              page: SettingsPages.DesktopPage,
              name: 'Desktop',
              icon: Icons.Monitor,
            }
          : undefined,
        {
          page: SettingsPages.MessagesPage,
          name: 'Messages',
          icon: Icons.Message,
        },
        {
          page: SettingsPages.MediaUploadsPage,
          name: 'Media & Uploads',
          icon: Icons.Photo,
        },
        {
          page: SettingsPages.AccountPage,
          name: 'Account',
          icon: Icons.User,
        },
        {
          page: SettingsPages.SearchPage,
          name: 'Search',
          icon: Icons.Search,
        },
        {
          page: SettingsPages.NotificationPage,
          name: 'Notifications',
          icon: Icons.Bell,
        },
        {
          page: SettingsPages.EmojisStickersPage,
          name: 'Emojis & Stickers',
          icon: Icons.Smile,
        },
        {
          page: SettingsPages.DevicesPage,
          name: 'Devices',
          icon: Icons.Monitor,
        },
        {
          page: SettingsPages.DeveloperToolsPage,
          name: 'Developer Tools',
          icon: Icons.Terminal,
        },
        {
          page: SettingsPages.AboutPage,
          name: 'About',
          icon: Icons.Info,
        },
      ].filter((item): item is SettingsMenuItem => item !== undefined),
    [includeDesktop]
  );

type SettingsProps = {
  initialPage?: SettingsPages;
  requestClose: () => void;
};
export function Settings({ initialPage, requestClose }: SettingsProps) {
  const userId = useAccount();
  const summary = useStreamItem('accounts', {}, undefined, userId);
  const displayName = summary?.displayName ?? getMxIdLocalPart(userId) ?? userId;
  const avatarUrl = summary?.avatarUrl;

  const screenSize = useScreenSizeContext();
  const desktopApp = isDesktopApp();
  const logoutDialogRef = useRef<HTMLDivElement>(null);
  const menuItems = useSettingsMenuItems(desktopApp);
  const { activePage, pageOpen, setPageOpen, selectPage, handlePageRequestClose } =
    useSettingsNavigation<SettingsPages>({
      initialPage,
      defaultPage: SettingsPages.GeneralPage,
      mobile: screenSize === ScreenSize.Mobile,
      scope: 'user-settings',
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
                <UserAvatar
                  userId={userId}
                  src={avatarUrl}
                  renderFallback={() => <Text size="H6">{nameInitials(displayName)}</Text>}
                />
              </Avatar>
              <Text size="H4" truncate>
                Settings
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
            <Box style={{ padding: config.space.S200 }} shrink="No" direction="Column">
              <UseStateProvider initial={false}>
                {(logout, setLogout) => (
                  <>
                    <Button
                      size="300"
                      variant="Critical"
                      fill="None"
                      radii="Pill"
                      before={<Icon src={Icons.Power} size="100" />}
                      onClick={() => setLogout(true)}
                    >
                      <Text size="B400">Logout</Text>
                    </Button>
                    {logout && (
                      <DrawerOrModal
                        open
                        desktopContent
                        scope="logout"
                        requestClose={() => setLogout(false)}
                        focusTrapOptions={{
                          onDeactivate: () => setLogout(false),
                          clickOutsideDeactivates: true,
                          escapeDeactivates: stopPropagation,
                          // Both buttons are disabled while logging out.
                          fallbackFocus: () => logoutDialogRef.current as HTMLDivElement,
                        }}
                      >
                        <LogoutDialog ref={logoutDialogRef} handleClose={() => setLogout(false)} />
                      </DrawerOrModal>
                    )}
                  </>
                )}
              </UseStateProvider>
            </Box>
          </Box>
        </PageNav>
      }
    >
      {activePage === SettingsPages.GeneralPage && (
        <General requestClose={handlePageRequestClose} />
      )}
      {activePage === SettingsPages.DesktopPage && desktopApp && (
        <Desktop requestClose={handlePageRequestClose} />
      )}
      {activePage === SettingsPages.MediaUploadsPage && (
        <MediaUploads requestClose={handlePageRequestClose} />
      )}
      {activePage === SettingsPages.MessagesPage && (
        <Messages requestClose={handlePageRequestClose} />
      )}
      {activePage === SettingsPages.AccountPage && (
        <Account requestClose={handlePageRequestClose} />
      )}
      {activePage === SettingsPages.NotificationPage && (
        <Notifications requestClose={handlePageRequestClose} />
      )}
      {activePage === SettingsPages.SearchPage && <Search requestClose={handlePageRequestClose} />}
      {activePage === SettingsPages.EmojisStickersPage && (
        <EmojisStickers requestClose={handlePageRequestClose} />
      )}
      {activePage === SettingsPages.DevicesPage && (
        <Devices requestClose={handlePageRequestClose} />
      )}
      {activePage === SettingsPages.DeveloperToolsPage && (
        <DeveloperTools requestClose={handlePageRequestClose} />
      )}
      {activePage === SettingsPages.AboutPage && (
        <About
          requestClose={handlePageRequestClose}
          // From a page on a narrow screen: the settings' own history
          // entries go first, so that Back has none of them left to spend.
          closeSettings={() => navigateAfterModalHistory(requestClose)}
        />
      )}
    </SettingsPageRoot>
  );
}
