import React, { useRef, useState } from 'react';
import { Box, Icon, IconButton, Icons, Menu, MenuItem, RectCords, Text, config } from 'folds';
import FocusTrap from 'focus-trap-react';
import { PopOut } from '../../components/popout';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import { stopPropagation } from '../../utils/keyboard';
import { useLongPress } from '../../hooks/useLongPress';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { mobileOrTablet } from '../../utils/user-agent';

const HOVER_OPEN_DELAY = 200;
const HOVER_CLOSE_DELAY = 200;

type RoomInputAddButtonProps = {
  disabled?: boolean;
  onPickFile: () => void;
  onCreatePoll: () => void;
};

/**
 * Composer "+" affordance. A plain click attaches a file (unchanged behavior),
 * so attachments stay one tap away. A desktop hover or right-click — and a
 * mobile long-press — reveal a small menu offering Attachment or Create poll.
 */
export function RoomInputAddButton({
  disabled,
  onPickFile,
  onCreatePoll,
}: RoomInputAddButtonProps) {
  const [anchor, setAnchor] = useState<RectCords>();
  const btnRef = useRef<HTMLButtonElement>(null);
  const openTimer = useRef<number>();
  const closeTimer = useRef<number>();

  const touch = useScreenSizeContext() === ScreenSize.Mobile || mobileOrTablet();

  const clearTimers = () => {
    if (openTimer.current !== undefined) window.clearTimeout(openTimer.current);
    if (closeTimer.current !== undefined) window.clearTimeout(closeTimer.current);
    openTimer.current = undefined;
    closeTimer.current = undefined;
  };

  const openMenu = () => {
    clearTimers();
    if (disabled || !btnRef.current) return;
    setAnchor(btnRef.current.getBoundingClientRect());
  };

  const closeMenu = () => {
    clearTimers();
    setAnchor(undefined);
  };

  const scheduleOpen = () => {
    if (disabled || anchor) return;
    clearTimers();
    openTimer.current = window.setTimeout(openMenu, HOVER_OPEN_DELAY);
  };

  const scheduleClose = () => {
    clearTimers();
    closeTimer.current = window.setTimeout(closeMenu, HOVER_CLOSE_DELAY);
  };

  const longPress = useLongPress(() => openMenu(), { ignoreInteractive: false });

  const handlePickFile = () => {
    closeMenu();
    onPickFile();
  };

  const handleCreatePoll = () => {
    closeMenu();
    onCreatePoll();
  };

  // Hover-to-open is desktop-only; on touch a stray synthetic mouseenter would
  // otherwise pop the menu after a tap.
  const hoverHandlers = touch ? {} : { onMouseEnter: scheduleOpen, onMouseLeave: scheduleClose };

  return (
    <PopOut
      anchor={anchor}
      position="Top"
      align="Start"
      offset={5}
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            returnFocusOnDeactivate: false,
            onDeactivate: closeMenu,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu onMouseEnter={clearTimers} onMouseLeave={touch ? undefined : scheduleClose}>
            <Box direction="Column" gap="100" style={{ padding: config.space.S100, minWidth: 160 }}>
              <MenuItem
                size="300"
                variant="Surface"
                radii="300"
                onClick={handlePickFile}
                before={<Icon size="100" src={Icons.Attachment} />}
              >
                <Text size="T300">Attachment</Text>
              </MenuItem>
              <MenuItem
                size="300"
                variant="Surface"
                radii="300"
                onClick={handleCreatePoll}
                before={<Icon size="100" src={Icons.OrderList} />}
              >
                <Text size="T300">Create poll</Text>
              </MenuItem>
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      <IconButton
        ref={btnRef}
        onClick={handlePickFile}
        onContextMenu={(evt: React.MouseEvent) => {
          evt.preventDefault();
          openMenu();
        }}
        disabled={disabled}
        variant="SurfaceVariant"
        size="300"
        radii="300"
        // Keep the soft keyboard / editor focus when opening the file picker, so
        // it returns after picking instead of staying gone.
        onMouseDown={(evt: React.MouseEvent) => evt.preventDefault()}
        {...hoverHandlers}
        {...longPress}
      >
        <Icon src={Icons.PlusCircle} />
      </IconButton>
    </PopOut>
  );
}
