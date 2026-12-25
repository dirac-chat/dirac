import React, { ReactNode, useMemo } from 'react';
import { useAccount } from '../../../backend/hooks';
import { makeCallPreferencesAtom } from '../../state/callPreferences';
import { makeClosedLobbyCategoriesAtom } from '../../state/closedLobbyCategories';
import { makeClosedNavCategoriesAtom } from '../../state/closedNavCategories';
import { makeHiddenMediaAtom } from '../../state/hiddenMedia';
import { CallPreferencesProvider } from '../../state/hooks/callPreferences';
import { ClosedLobbyCategoriesProvider } from '../../state/hooks/closedLobbyCategories';
import { ClosedNavCategoriesProvider } from '../../state/hooks/closedNavCategories';
import { HiddenMediaProvider } from '../../state/hooks/hiddenMedia';
import { HiddenMediaSync } from '../../state/hooks/hiddenMediaSync';
import { NavToActivePathProvider } from '../../state/hooks/navToActivePath';
import { OpenedSidebarFolderProvider } from '../../state/hooks/openedSidebarFolder';
import { RoomNotificationOverridesProvider } from '../../state/hooks/roomNotificationOverrides';
import { RoomNotificationSync } from '../../state/hooks/roomNotificationSync';
import { makeNavToActivePathAtom } from '../../state/navToActivePath';
import { makeOpenedSidebarFolderAtom } from '../../state/openedSidebarFolder';
import { makeRoomNotificationOverridesAtom } from '../../state/roomNotificationOverrides';

const openStores = (account: string) => ({
  lastPlaces: makeNavToActivePathAtom(account),
  closedCategories: makeClosedNavCategoriesAtom(account),
  closedLobby: makeClosedLobbyCategoriesAtom(account),
  openFolders: makeOpenedSidebarFolderAtom(account),
  calls: makeCallPreferencesAtom(account),
  hiddenMedia: makeHiddenMediaAtom(account),
  roomOverrides: makeRoomNotificationOverridesAtom(account),
});

/** What this browser keeps for the open account alone, read from its own entries. */
export function ClientInitStorageAtom({ children }: { children: ReactNode }) {
  const account = useAccount();
  const stores = useMemo(() => openStores(account), [account]);

  return (
    <NavToActivePathProvider value={stores.lastPlaces}>
      <ClosedNavCategoriesProvider value={stores.closedCategories}>
        <ClosedLobbyCategoriesProvider value={stores.closedLobby}>
          <OpenedSidebarFolderProvider value={stores.openFolders}>
            <CallPreferencesProvider value={stores.calls}>
              <HiddenMediaProvider value={stores.hiddenMedia}>
                <RoomNotificationOverridesProvider value={stores.roomOverrides}>
                  <HiddenMediaSync>
                    <RoomNotificationSync>{children}</RoomNotificationSync>
                  </HiddenMediaSync>
                </RoomNotificationOverridesProvider>
              </HiddenMediaProvider>
            </CallPreferencesProvider>
          </OpenedSidebarFolderProvider>
        </ClosedLobbyCategoriesProvider>
      </ClosedNavCategoriesProvider>
    </NavToActivePathProvider>
  );
}
