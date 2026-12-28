import React, { useEffect, useState } from 'react';
import { Box, Button, Modal, Overlay, OverlayBackdrop, Text, config } from 'folds';
import { AlreadySignedIn, onAlreadySignedIn } from '../utils/alreadySignedIn';
import { DIALOG_START } from '../utils/dialogFocus';
import { DialogTrap } from './DialogTrap';
import { OverlayCenter } from './OverlayCenter';

/**
 * Says that a login went to an account this device had signed in already,
 * instead of signing it in a second time.
 */
export function AlreadySignedInNotice() {
  const [switched, setSwitched] = useState<AlreadySignedIn>();
  useEffect(() => onAlreadySignedIn(setSwitched), []);

  if (!switched) return null;
  const close = () => setSwitched(undefined);
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap requestClose={close}>
          <Modal size="500" variant="Background">
            <Box
              direction="Column"
              gap="400"
              style={{ padding: config.space.S400 }}
              role="dialog"
              aria-modal
              aria-label="Already Signed In"
              data-testid="already-signed-in-notice"
            >
              <Text size="H4">Already Signed In</Text>
              <Text size="T300">
                {switched.stayed
                  ? `${switched.account} is already signed in.`
                  : `Switched to ${switched.account}, which was already signed in.`}
              </Text>
              {switched.sessionLeft && (
                <Text size="T300">
                  Dirac couldn’t sign out the extra session created by this sign-in. It will try
                  again each time it starts. Until then, the extra session may appear in your device
                  list.
                </Text>
              )}
              <Button {...DIALOG_START} variant="Primary" onClick={close}>
                <Text size="B400">OK</Text>
              </Button>
            </Box>
          </Modal>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}
