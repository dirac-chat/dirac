import React, { ReactNode, useMemo } from 'react';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { makeClosedNavCategoriesAtom } from '../../state/closedNavCategories';
import { ClosedNavCategoriesProvider } from '../../state/hooks/closedNavCategories';
import { makeClosedLobbyCategoriesAtom } from '../../state/closedLobbyCategories';
import { ClosedLobbyCategoriesProvider } from '../../state/hooks/closedLobbyCategories';
import { makeNavToActivePathAtom } from '../../state/navToActivePath';
import { NavToActivePathProvider } from '../../state/hooks/navToActivePath';
import { makeOpenedSidebarFolderAtom } from '../../state/openedSidebarFolder';
import { OpenedSidebarFolderProvider } from '../../state/hooks/openedSidebarFolder';
import { makeCallPreferencesAtom } from '../../state/callPreferences';
import { CallPreferencesProvider } from '../../state/hooks/callPreferences';
import { makeHiddenMediaAtom } from '../../state/hiddenMedia';
import { HiddenMediaProvider } from '../../state/hooks/hiddenMedia';
import { HiddenMediaSync } from '../../state/hooks/hiddenMediaSync';
import { makeRoomNotificationOverridesAtom } from '../../state/roomNotificationOverrides';
import { RoomNotificationOverridesProvider } from '../../state/hooks/roomNotificationOverrides';
import { RoomNotificationSync } from '../../state/hooks/roomNotificationSync';

type ClientInitStorageAtomProps = {
  children: ReactNode;
};
export function ClientInitStorageAtom({ children }: ClientInitStorageAtomProps) {
  const mx = useMatrixClient();
  const userId = mx.getUserId()!;

  const closedNavCategoriesAtom = useMemo(() => makeClosedNavCategoriesAtom(userId), [userId]);

  const closedLobbyCategoriesAtom = useMemo(() => makeClosedLobbyCategoriesAtom(userId), [userId]);

  const navToActivePathAtom = useMemo(() => makeNavToActivePathAtom(userId), [userId]);

  const openedSidebarFolderAtom = useMemo(() => makeOpenedSidebarFolderAtom(userId), [userId]);
  const callPreferencesAtom = useMemo(() => makeCallPreferencesAtom(userId), [userId]);
  const hiddenMediaAtom = useMemo(() => makeHiddenMediaAtom(userId), [userId]);
  const roomNotificationOverridesAtom = useMemo(
    () => makeRoomNotificationOverridesAtom(userId),
    [userId]
  );

  return (
    <ClosedNavCategoriesProvider value={closedNavCategoriesAtom}>
      <ClosedLobbyCategoriesProvider value={closedLobbyCategoriesAtom}>
        <NavToActivePathProvider value={navToActivePathAtom}>
          <OpenedSidebarFolderProvider value={openedSidebarFolderAtom}>
            <CallPreferencesProvider value={callPreferencesAtom}>
              <HiddenMediaProvider value={hiddenMediaAtom}>
                <RoomNotificationOverridesProvider value={roomNotificationOverridesAtom}>
                  <HiddenMediaSync>
                    <RoomNotificationSync>{children}</RoomNotificationSync>
                  </HiddenMediaSync>
                </RoomNotificationOverridesProvider>
              </HiddenMediaProvider>
            </CallPreferencesProvider>
          </OpenedSidebarFolderProvider>
        </NavToActivePathProvider>
      </ClosedLobbyCategoriesProvider>
    </ClosedNavCategoriesProvider>
  );
}
