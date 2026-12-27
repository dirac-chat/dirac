import React, { useCallback } from 'react';
import { Icons, RectCords } from 'folds';
import { FocusTrap } from 'focus-trap-react';
import type { RoomSummary } from '../../../../backend/protocol.gen';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { LeavePrompt } from '../../../components/leave-prompt';
import { PopOut } from '../../../components/popout';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { stopPropagation } from '../../../utils/keyboard';
import { InvitePeople } from '../../invite-people';
import { JumpToTime } from '../jump-to-time/JumpToTime';
import { HeaderButton } from './HeaderButton';
import { BesideItems, MenuDialog, RoomMenu } from './RoomMenu';
import { useCopyRoomLink } from './useCopyRoomLink';
import { useInRoom } from './useInRoom';

type RoomMenuButtonProps = {
  room: RoomSummary;
  canInvite: boolean;
  beside?: BesideItems;
};

/** The room's menu with its button and the dialogs it opens. */
export function RoomMenuButton({ room, canInvite, beside }: RoomMenuButtonProps) {
  const { roomId } = room;
  const { navigateRoom } = useRoomNavigate();
  const [anchor, setAnchor] = useInRoom<RectCords>(roomId);
  const [dialog, setDialog] = useInRoom<MenuDialog>(roomId);
  const { copy, prepare } = useCopyRoomLink(room);
  const closeMenu = useCallback(() => setAnchor(undefined), [setAnchor]);
  const closeDialog = () => setDialog(undefined);

  return (
    <>
      <PopOut
        anchor={anchor}
        position="Bottom"
        align="End"
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              // `PopOut` gives it back to who works with keys. After the mouse
              // one goes on writing.
              returnFocusOnDeactivate: false,
              onDeactivate: closeMenu,
              clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
              allowOutsideClick: drawerAwareAllowOutsideClick,
              isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
              isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
              escapeDeactivates: stopPropagation,
            }}
          >
            <RoomMenu
              room={room}
              canInvite={canInvite}
              beside={beside}
              onCopyLink={copy}
              onDialog={setDialog}
              requestClose={closeMenu}
            />
          </FocusTrap>
        }
      >
        <HeaderButton
          icon={Icons.VerticalDots}
          label="More options"
          hint="More Options"
          lit={!!anchor}
          last
          opensMenu
          onPress={(button) => {
            prepare();
            setAnchor(button.getBoundingClientRect());
          }}
        />
      </PopOut>
      {dialog === 'invite' && <InvitePeople roomId={roomId} requestClose={closeDialog} />}
      {dialog === 'jump' && (
        <JumpToTime
          roomId={roomId}
          onCancel={closeDialog}
          onSubmit={(eventId) => {
            closeDialog();
            navigateRoom(roomId, eventId);
          }}
        />
      )}
      {dialog === 'leave' && (
        <LeavePrompt roomId={roomId} onDone={closeDialog} onCancel={closeDialog} />
      )}
    </>
  );
}
