import React, { useEffect, useRef, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Box, config, Dialog, Overlay, OverlayBackdrop, Spinner, Text } from 'folds';
import { OverlayCenter } from './OverlayCenter';
import { followUpdateInstall } from '../utils/desktop';

/**
 * While the desktop app installs an update, until the installer closes it:
 * the app takes no submissions (see `followUpdateInstall`), and says why.
 */
export function DesktopUpdateInstall() {
  const [installing, setInstalling] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);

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
        <FocusTrap
          focusTrapOptions={{
            initialFocus: () => dialogRef.current ?? false,
            fallbackFocus: () => dialogRef.current ?? document.body,
            clickOutsideDeactivates: false,
            escapeDeactivates: false,
          }}
        >
          <Dialog ref={dialogRef} tabIndex={-1} role="alertdialog" aria-busy="true">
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
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
