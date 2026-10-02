import React from 'react';
import { Box, Button, Text } from 'folds';
import { SplashScreen } from '../../components/splash-screen';
import { useAppBackend } from '../../components/BackendLoader';
import { useAccount, useStreamSize } from '../../../backend/hooks';
import { removeAccount } from '../../utils/accountRemoval';

/** Stands in for the parts of the client that have not moved to the backend yet. */
export function PortInProgress() {
  const backend = useAppBackend();
  const account = useAccount();
  const rooms = useStreamSize('rooms', {}, account);

  return (
    <SplashScreen>
      <Box direction="Column" grow="Yes" alignItems="Center" justifyContent="Center" gap="400">
        <Text data-testid="signed-in-as">{`Signed in as ${account}`}</Text>
        <Text size="T300" data-testid="room-count">{`${rooms} rooms`}</Text>
        <Button variant="Secondary" onClick={() => removeAccount(backend, account)}>
          <Text as="span" size="B400">
            Logout
          </Text>
        </Button>
      </Box>
    </SplashScreen>
  );
}
