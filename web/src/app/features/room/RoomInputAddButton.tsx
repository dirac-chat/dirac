import React, { useState } from 'react';
import { Box, Icon, IconButton, Icons, MenuItem, Text, config } from 'folds';
import { MobileActionMenu } from '../../components/mobile-action-menu';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';

type RoomInputAddButtonProps = {
  disabled?: boolean;
  onPickFile: () => void;
  onPickPhoto: () => void;
  /** Absent where polls cannot be created. */
  onCreatePoll?: () => void;
};

/**
 * Composer "+" affordance.
 *
 * On wide viewports a click attaches a file directly — poll creation lives in
 * its own dedicated button in the composer's right-side cluster (RoomInput),
 * so no menu is needed here.
 *
 * On mobile a plain tap opens a Discord-style bottom drawer offering
 * Photos & videos, Files and Create poll. Attaching is one tap further away
 * than on desktop, but in exchange every composer action is discoverable
 * without hover or long-press.
 */
export function RoomInputAddButton({
  disabled,
  onPickFile,
  onPickPhoto,
  onCreatePoll,
}: RoomInputAddButtonProps) {
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const [drawerOpen, setDrawerOpen] = useState(false);

  const select = (action: () => void) => {
    setDrawerOpen(false);
    action();
  };

  return (
    <>
      <IconButton
        onClick={() => (mobile ? setDrawerOpen(true) : onPickFile())}
        disabled={disabled}
        variant="SurfaceVariant"
        size="300"
        radii="300"
        aria-label="Attach"
        // Keep the soft keyboard / editor focus when opening the drawer or the
        // file picker, so it returns after picking instead of staying gone.
        onMouseDown={(evt: React.MouseEvent) => evt.preventDefault()}
      >
        <Icon src={Icons.PlusCircle} />
      </IconButton>

      {mobile && (
        <MobileActionMenu open={drawerOpen} requestClose={() => setDrawerOpen(false)}>
          <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
            <MenuItem
              size="300"
              variant="Surface"
              radii="300"
              onClick={() => select(onPickPhoto)}
              before={<Icon size="100" src={Icons.Photo} />}
            >
              <Text size="T300">Photos &amp; videos</Text>
            </MenuItem>
            <MenuItem
              size="300"
              variant="Surface"
              radii="300"
              onClick={() => select(onPickFile)}
              before={<Icon size="100" src={Icons.File} />}
            >
              <Text size="T300">Files</Text>
            </MenuItem>
            {onCreatePoll && (
              <MenuItem
                size="300"
                variant="Surface"
                radii="300"
                onClick={() => select(onCreatePoll)}
                before={<Icon size="100" src={Icons.OrderList} />}
              >
                <Text size="T300">Create poll</Text>
              </MenuItem>
            )}
          </Box>
        </MobileActionMenu>
      )}
    </>
  );
}
