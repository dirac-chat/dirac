import React, { useEffect, useState } from 'react';
import { Box, config, Dialog, Overlay, OverlayBackdrop, Spinner, Text } from 'folds';
import { OverlayCenter } from './OverlayCenter';
import { DialogTrap } from './DialogTrap';
import { followUpdateInstall } from '../utils/desktop';

/**
 * While the desktop app installs an update, until the installer closes it:
 * the app takes no submissions (see `followUpdateInstall`), and says why.
 */
export function DesktopUpdateInstall() {
  const [installing, setInstalling] = useState(false);

  useEffect(
    () =>
      followUpdateInstall((now) => {
        if (now && document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        setInstalling(now);
      }),
    []
  );

  if (!installing) return null;
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap
          focusTrapOptions={{
            clickOutsideDeactivates: false,
            escapeDeactivates: false,
          }}
        >
          <Dialog role="alertdialog" aria-busy="true">
            <Box
              direction="Column"
              alignItems="Center"
              gap="400"
              style={{ padding: config.space.S500 }}
            >
              <Spinner variant="Secondary" size="600" />
              <Text>Installing update…</Text>
            </Box>
          </Dialog>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}
