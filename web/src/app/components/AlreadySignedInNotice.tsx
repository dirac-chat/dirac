import React, { useEffect, useState } from 'react';
import { Box, Button, Text, config } from 'folds';
import { Modal500 } from './Modal500';
import { AlreadySignedIn, onAlreadySignedIn } from '../utils/alreadySignedIn';
import { DIALOG_START } from '../utils/dialogFocus';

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
    <Modal500 requestClose={close}>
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
            Dirac could not yet sign out the extra session this sign-in made on your homeserver. It
            tries again each time it starts; until then the session may be listed among the
            account&apos;s devices.
          </Text>
        )}
        <Button {...DIALOG_START} variant="Primary" onClick={close}>
          <Text size="B400">OK</Text>
        </Button>
      </Box>
    </Modal500>
  );
}
