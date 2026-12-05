import React, { useEffect, useState } from 'react';
import { Box, Button, Text, config } from 'folds';
import { Modal500 } from './Modal500';
import { onSessionLeft } from '../utils/accountRemoval';
import { SessionLeft, sessionLeftText } from '../utils/sessionLeft';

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
        <Text size="H4">{current.ended ? 'Signed Out' : 'Session Still Open'}</Text>
        <Text size="T300">{sessionLeftText(current)}</Text>
        <Button variant="Primary" onClick={close}>
          <Text size="B400">OK</Text>
        </Button>
      </Box>
    </Modal500>
  );
}
