import { SyncState } from 'matrix-js-sdk';
import React from 'react';
import { Box, config, Line, Text } from 'folds';
import { useConnectionState } from '../../state/hooks/connectionState';
import { ContainerColor } from '../../styles/ContainerColor.css';

export function SyncStatus() {
  // Driven by the shared connection atom (fed by `ConnectionStateBinder`), not
  // a private subscription. The banner tracks the raw sync state only: the
  // `offline` fast-fail belongs to the send gate, not to this banner, which
  // must keep reporting what sync itself is doing.
  const { syncState, previousSyncState } = useConnectionState();

  if (
    (syncState === SyncState.Prepared ||
      syncState === SyncState.Syncing ||
      syncState === SyncState.Catchup) &&
    previousSyncState !== SyncState.Syncing
  ) {
    return (
      <Box direction="Column" shrink="No">
        <Box
          className={ContainerColor({ variant: 'Success' })}
          style={{ padding: `${config.space.S100} 0` }}
          alignItems="Center"
          justifyContent="Center"
        >
          <Text size="L400">Connecting...</Text>
        </Box>
        <Line variant="Success" size="300" />
      </Box>
    );
  }

  if (syncState === SyncState.Reconnecting) {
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

  if (syncState === SyncState.Error) {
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
