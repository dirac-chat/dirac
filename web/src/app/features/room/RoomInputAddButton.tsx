import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Box, Icon, IconButton, Icons, Menu, MenuItem, Text, config } from 'folds';
import { MobileActionMenu } from '../../components/mobile-action-menu';
import { useLongPress } from '../../hooks/useLongPress';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { mobileOrTablet } from '../../utils/user-agent';

const OPEN_DELAY = 120;
const CLOSE_DELAY = 200;
const GAP = 6;

type RoomInputAddButtonProps = {
  disabled?: boolean;
  onPickFile: () => void;
  onCreatePoll: () => void;
};

/**
 * Composer "+" affordance. A plain click attaches a file (unchanged behavior),
 * so attachments stay one tap away. A desktop hover or right-click — and a
 * mobile long-press — reveal a small menu offering Attachment or Create poll.
 *
 * Desktop uses a lightweight portal popover rather than folds `PopOut`: the
 * latter mounts a viewport-covering layer that steals hover from the trigger,
 * which turns a hover-to-open menu into a flicker loop. This popover only
 * occupies its own box above the button, so hovering the "+" stays stable.
 */
export function RoomInputAddButton({
  disabled,
  onPickFile,
  onCreatePoll,
}: RoomInputAddButtonProps) {
  const touch = useScreenSizeContext() === ScreenSize.Mobile || mobileOrTablet();
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const openTimer = useRef<number>();
  const closeTimer = useRef<number>();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [pos, setPos] = useState<{ left: number; bottom: number }>();

  const clearTimers = useCallback(() => {
    if (openTimer.current !== undefined) window.clearTimeout(openTimer.current);
    if (closeTimer.current !== undefined) window.clearTimeout(closeTimer.current);
    openTimer.current = undefined;
    closeTimer.current = undefined;
  }, []);

  const computePos = useCallback(() => {
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setPos({ left: r.left, bottom: window.innerHeight - r.top + GAP });
  }, []);

  const doOpen = useCallback(() => {
    clearTimers();
    if (disabled) return;
    computePos();
    setOpen(true);
  }, [clearTimers, computePos, disabled]);

  const doClose = useCallback(() => {
    clearTimers();
    setOpen(false);
    setPinned(false);
  }, [clearTimers]);

  const scheduleOpen = useCallback(() => {
    if (disabled || open) return;
    clearTimers();
    openTimer.current = window.setTimeout(doOpen, OPEN_DELAY);
  }, [clearTimers, disabled, doOpen, open]);

  const scheduleClose = useCallback(() => {
    if (pinned) return;
    clearTimers();
    closeTimer.current = window.setTimeout(doClose, CLOSE_DELAY);
  }, [clearTimers, doClose, pinned]);

  // Close the pinned/open popover on outside interaction or Escape.
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popRef.current?.contains(target) || btnRef.current?.contains(target)) return;
      doClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') doClose();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, doClose]);

  // Keep the popover glued to the button while it moves under it.
  useEffect(() => {
    if (!open) return undefined;
    const reposition = () => computePos();
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [open, computePos]);

  const longPress = useLongPress(() => setDrawerOpen(true), { ignoreInteractive: false });

  const select = (action: () => void) => {
    doClose();
    setDrawerOpen(false);
    action();
  };

  const menuContent = (
    <Box direction="Column" gap="100" style={{ padding: config.space.S100, minWidth: 168 }}>
      <MenuItem
        size="300"
        variant="Surface"
        radii="300"
        onClick={() => select(onPickFile)}
        before={<Icon size="100" src={Icons.Attachment} />}
      >
        <Text size="T300">Attachment</Text>
      </MenuItem>
      <MenuItem
        size="300"
        variant="Surface"
        radii="300"
        onClick={() => select(onCreatePoll)}
        before={<Icon size="100" src={Icons.OrderList} />}
      >
        <Text size="T300">Create poll</Text>
      </MenuItem>
    </Box>
  );

  return (
    <>
      <IconButton
        ref={btnRef}
        onClick={() => {
          doClose();
          onPickFile();
        }}
        onContextMenu={(evt: React.MouseEvent) => {
          evt.preventDefault();
          if (touch) return;
          setPinned(true);
          doOpen();
        }}
        disabled={disabled}
        variant="SurfaceVariant"
        size="300"
        radii="300"
        // Keep the soft keyboard / editor focus when opening the file picker, so
        // it returns after picking instead of staying gone.
        onMouseDown={(evt: React.MouseEvent) => evt.preventDefault()}
        onMouseEnter={touch ? undefined : scheduleOpen}
        onMouseLeave={touch ? undefined : scheduleClose}
        {...(touch ? longPress : {})}
      >
        <Icon src={Icons.PlusCircle} />
      </IconButton>

      {!touch &&
        open &&
        pos &&
        createPortal(
          <div
            ref={popRef}
            onMouseEnter={clearTimers}
            onMouseLeave={scheduleClose}
            style={{
              position: 'fixed',
              left: pos.left,
              bottom: pos.bottom,
              zIndex: config.zIndex.Max,
            }}
          >
            <Menu>{menuContent}</Menu>
          </div>,
          document.body
        )}

      {touch && (
        <MobileActionMenu open={drawerOpen} requestClose={() => setDrawerOpen(false)}>
          {menuContent}
        </MobileActionMenu>
      )}
    </>
  );
}
