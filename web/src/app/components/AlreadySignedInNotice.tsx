import React, { useEffect, useState } from 'react';
import { Box, Button, Text, config } from 'folds';
import { Modal500 } from './Modal500';
import { onAlreadySignedIn } from '../utils/alreadySignedIn';

/**
 * Says that a login went to an account this device had signed in already,
 * instead of signing it in a second time.
 */
export function AlreadySignedInNotice() {
  const [account, setAccount] = useState<string>();
  useEffect(() => onAlreadySignedIn(setAccount), []);

  if (!account) return null;
  const close = () => setAccount(undefined);
  return (
    <Modal500 requestClose={close}>
      <Box
        direction="Column"
        gap="400"
        style={{ padding: config.space.S400 }}
        data-testid="already-signed-in-notice"
      >
        <Text size="H4">Already Signed In</Text>
        <Text size="T300">{`Switched to ${account}, which was already signed in.`}</Text>
        <Button variant="Primary" onClick={close}>
          <Text size="B400">OK</Text>
        </Button>
      </Box>
    </Modal500>
  );
}
