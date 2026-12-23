import React from 'react';
import { Menu, toRem } from 'folds';
import { FocusTrap } from 'focus-trap-react';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from './drawer/focusTrap';
import { useCloseUserRoomProfile, useUserRoomProfileState } from '../state/hooks/userRoomProfile';
import { UserRoomProfile } from './user-profile';
import { ProfileRoomProvider } from './user-profile/context';
import { UserRoomProfileState } from '../state/userRoomProfile';
import { useRoomSummary } from '../hooks/useRooms';
import { stopPropagation } from '../utils/keyboard';
import { AsWithLists } from '../features/preferences/As';
import { PopOut } from './popout';
import { DialogErrorBoundary } from './error-boundary';

function UserRoomProfileContextMenu({ state }: { state: UserRoomProfileState }) {
  const { roomId, userId, cords, position } = state;
  const room = useRoomSummary(roomId);

  const close = useCloseUserRoomProfile();

  if (!room) return null;

  return (
    <PopOut
      anchor={cords}
      position={position ?? 'Top'}
      align="Start"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: close,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu style={{ width: toRem(340) }}>
            <ProfileRoomProvider value={roomId}>
              <UserRoomProfile userId={userId} />
            </ProfileRoomProvider>
          </Menu>
        </FocusTrap>
      }
    />
  );
}

/** Shows the profile a click on a user asked for, next to what was clicked. */
export function UserRoomProfileRenderer() {
  const state = useUserRoomProfileState();
  const close = useCloseUserRoomProfile();

  if (!state) return null;
  const { who } = state;
  const profile = <UserRoomProfileContextMenu state={state} />;
  return (
    <DialogErrorBoundary label="User profile" onClose={close}>
      {who ? <AsWithLists who={who}>{profile}</AsWithLists> : profile}
    </DialogErrorBoundary>
  );
}
