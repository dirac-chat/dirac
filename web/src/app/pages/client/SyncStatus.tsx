import React from 'react';
import { Box, config, Line, Text } from 'folds';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { useAccount, useStreamValue } from '../../../backend/hooks';
import { unreachableText } from './unreachable';

/** A banner while the account's sync is not running. */
export function SyncStatus() {
  const account = useAccount();
  const session = useStreamValue('session', {}, account);
  const sync = session?.sync;

  if ((sync === 'offline' || sync === 'error') && session?.unreachable) {
    return (
      <Box direction="Column" shrink="No">
        <Box
          className={ContainerColor({ variant: 'Critical' })}
          style={{ padding: `${config.space.S100} ${config.space.S300}` }}
          alignItems="Center"
          justifyContent="Center"
        >
          <Text size="L400" align="Center">
            {unreachableText(session.unreachable.message)}
          </Text>
        </Box>
        <Line variant="Critical" size="300" />
      </Box>
    );
  }

  if (sync === 'offline') {
    return (
      <Box direction="Column" shrink="No">
        <Box
          className={ContainerColor({ variant: 'Warning' })}
          style={{ padding: `${config.space.S100} 0` }}
          alignItems="Center"
          justifyContent="Center"
        >
          <Text size="L400">Connection Lost! Reconnecting...</Text>
        </Box>
        <Line variant="Warning" size="300" />
      </Box>
    );
  }

  if (sync === 'error') {
    return (
      <Box direction="Column" shrink="No">
        <Box
          className={ContainerColor({ variant: 'Critical' })}
          style={{ padding: `${config.space.S100} 0` }}
          alignItems="Center"
          justifyContent="Center"
        >
          <Text size="L400">Connection Lost!</Text>
        </Box>
        <Line variant="Critical" size="300" />
      </Box>
    );
  }

  return null;
}
