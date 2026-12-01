import React, { useEffect, useState } from 'react';
import { Box, Button, Text, config } from 'folds';
import { Modal500 } from './Modal500';
import { SessionLeft, onSessionLeft } from '../utils/accountRemoval';

/**
 * Says so when the homeserver did not take the end of a removed account's
 * session: the account is gone from this device, but the homeserver may
 * still list the device until the backend gets through to it.
 */
export function SessionLeftNotice() {
  const [left, setLeft] = useState<SessionLeft[]>([]);
  useEffect(() => onSessionLeft((one) => setLeft((all) => [...all, one])), []);

  const [current] = left;
  if (!current) return null;
  const close = () => setLeft((all) => all.slice(1));
  return (
    <Modal500 requestClose={close}>
      <Box
        direction="Column"
        gap="400"
        style={{ padding: config.space.S400 }}
        data-testid="session-left-notice"
      >
        <Text size="H4">Session Still Open</Text>
        <Text size="T300">
          {`${
            current.userId ?? 'The account'
          } was removed from this device, but its homeserver could not be told that the session ended. Until it is, the session may still be listed among the account's devices. Dirac tries again each time it starts; you can also sign the device out from another session.`}
        </Text>
        <Button variant="Primary" onClick={close}>
          <Text size="B400">OK</Text>
        </Button>
      </Box>
    </Modal500>
  );
}
