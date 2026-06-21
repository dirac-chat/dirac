import React, { useMemo, useState } from 'react';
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
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Text,
} from 'folds';
import FocusTrap from 'focus-trap-react';
import { General } from './general';
import { PageNav, PageNavContent, PageNavHeader, SettingsPageRoot } from '../../components/page';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { Account } from './account';
import { useUserProfile } from '../../hooks/useUserProfile';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { getMxIdLocalPart, mxcUrlToHttp } from '../../utils/matrix';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { UserAvatar } from '../../components/user-avatar';
import { nameInitials } from '../../utils/common';
import { Notifications } from './notifications';
import { Devices } from './devices';
import { Desktop } from './desktop';
import { EmojisStickers } from './emojis-stickers';
import { DeveloperTools } from './developer-tools';
import { About } from './about';
import { Messages } from './messages';
import { MediaUploads } from './media-uploads';
import { Search } from './search';
import { UseStateProvider } from '../../components/UseStateProvider';
import { stopPropagation } from '../../utils/keyboard';
import { LogoutDialog } from '../../components/LogoutDialog';
import { isDesktopApp } from '../../utils/desktop';
import { useSettingsBackNav } from '../../hooks/useSettingsBackNav';

export enum SettingsPages {
  GeneralPage,
  DesktopPage,
  MessagesPage,
  MediaUploadsPage,
  SearchPage,
  AccountPage,
  NotificationPage,
  DevicesPage,
  EmojisStickersPage,
  DeveloperToolsPage,
  AboutPage,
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
          page: SettingsPages.SearchPage,
          name: 'Search',
          icon: Icons.Search,
        },
        {
          page: SettingsPages.AccountPage,
          name: 'Account',
          icon: Icons.User,
        },
        {
          page: SettingsPages.NotificationPage,
          name: 'Notifications',
          icon: Icons.Bell,
        },
        {
          page: SettingsPages.DevicesPage,
          name: 'Devices',
          icon: Icons.Monitor,
        },
        {
          page: SettingsPages.EmojisStickersPage,
          name: 'Emojis & Stickers',
          icon: Icons.Smile,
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
  const mx = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const userId = mx.getUserId()!;
  const profile = useUserProfile(userId);
  const displayName = profile.displayName ?? getMxIdLocalPart(userId) ?? userId;
  const avatarUrl = profile.avatarUrl
    ? mxcUrlToHttp(mx, profile.avatarUrl, useAuthentication, 96, 96, 'crop') ?? undefined
    : undefined;

  const screenSize = useScreenSizeContext();
  const desktopApp = isDesktopApp();
  const [activePage, setActivePage] = useState<SettingsPages | undefined>(() => {
    if (initialPage) return initialPage;
    return screenSize === ScreenSize.Mobile ? undefined : SettingsPages.GeneralPage;
  });
  const menuItems = useSettingsMenuItems(desktopApp);

  const handlePageRequestClose = () => {
    if (screenSize === ScreenSize.Mobile) {
      setActivePage(undefined);
      return;
    }
    requestClose();
  };

  useSettingsBackNav({
    scope: 'user-settings',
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
                      <Overlay open backdrop={<OverlayBackdrop />}>
                        <OverlayCenter>
                          <FocusTrap
                            focusTrapOptions={{
                              onDeactivate: () => setLogout(false),
                              clickOutsideDeactivates: true,
                              escapeDeactivates: stopPropagation,
                            }}
                          >
                            <LogoutDialog handleClose={() => setLogout(false)} />
                          </FocusTrap>
                        </OverlayCenter>
                      </Overlay>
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
      {activePage === SettingsPages.SearchPage && <Search requestClose={handlePageRequestClose} />}
      {activePage === SettingsPages.AccountPage && (
        <Account requestClose={handlePageRequestClose} />
      )}
      {activePage === SettingsPages.NotificationPage && (
        <Notifications requestClose={handlePageRequestClose} />
      )}
      {activePage === SettingsPages.DevicesPage && (
        <Devices requestClose={handlePageRequestClose} />
      )}
      {activePage === SettingsPages.EmojisStickersPage && (
        <EmojisStickers requestClose={handlePageRequestClose} />
      )}
      {activePage === SettingsPages.DeveloperToolsPage && (
        <DeveloperTools requestClose={handlePageRequestClose} />
      )}
      {activePage === SettingsPages.AboutPage && <About requestClose={handlePageRequestClose} />}
    </SettingsPageRoot>
  );
}
