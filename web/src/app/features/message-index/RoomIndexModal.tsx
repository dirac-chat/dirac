import React, { useCallback } from 'react';
import {
  Box,
  Button,
  config,
  Header,
  Icon,
  IconButton,
  Icons,
  Spinner,
  Switch,
  Text,
} from 'folds';
import { Modal500 } from '../../components/Modal500';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { getBackfillManager } from './BackfillManager';
import { getMessageIndexClient } from './MessageIndexClient';
import { useRoomIndexStatus } from './useRoomIndexStatus';

type RoomIndexModalProps = {
  roomId: string;
  requestClose: () => void;
};

export function RoomIndexModal({ roomId, requestClose }: RoomIndexModalProps) {
  const mx = useMatrixClient();
  const { status, loading, refresh } = useRoomIndexStatus(roomId);

  const room = mx.getRoom(roomId);
  const roomName = room?.name ?? roomId;

  const handleToggleBackfetch = useCallback(
    async (enabled: boolean) => {
      const client = getMessageIndexClient();
      const liveEvents = room?.getLiveTimeline().getEvents();
      const latestEventId = liveEvents?.[liveEvents.length - 1]?.getId();

      await client.setBackfetchEnabled(roomId, enabled, latestEventId);
      if (enabled) {
        const manager = getBackfillManager(mx);
        manager.start();
        manager.wake();
      }
      refresh();
    },
    [mx, room, roomId, refresh]
  );

  const handleDeleteIndex = useCallback(async () => {
    const client = getMessageIndexClient();
    await client.deleteRoomIndex(roomId);
    refresh();
  }, [roomId, refresh]);

  const statusText = status
    ? `${status.eventCount} messages indexed${status.isBackwardComplete ? ' (main backfill complete)' : ''}`
    : 'Not indexed yet';

  const jobStatusText = status
    ? `Jobs: ${status.pendingJobs} pending, ${status.runningJobs} running, ${status.blockedJobs} blocked${status.mainJobStatus ? `, main=${status.mainJobStatus}` : ''}`
    : undefined;

  return (
    <Modal500 requestClose={requestClose}>
      <Header
        style={{
          padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
          borderBottomWidth: config.borderWidth.B300,
        }}
        variant="Surface"
        size="500"
      >
        <Box grow="Yes" alignItems="Center" gap="200">
          <Text size="H4" truncate>
            Search Index
          </Text>
        </Box>
        <IconButton size="300" onClick={requestClose} radii="300">
          <Icon src={Icons.Cross} />
        </IconButton>
      </Header>

      <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
        <Box direction="Column" gap="200">
          <Text size="T300" priority="300">
            Room
          </Text>
          <Text size="T400">{roomName}</Text>
        </Box>

        <Box direction="Column" gap="200">
          <Text size="T300" priority="300">
            Index Status
          </Text>
          {loading ? (
            <Spinner size="200" variant="Secondary" />
          ) : (
            <Box direction="Column" gap="100">
              <Text size="T400">{statusText}</Text>
              {jobStatusText && (
                <Text size="T300" priority="300">
                  {jobStatusText}
                </Text>
              )}
            </Box>
          )}
        </Box>

        <Box direction="Column" gap="300">
          <Box alignItems="Center" justifyContent="SpaceBetween">
            <Text size="T300">Enable continuous backfetching</Text>
            <Switch
              variant="Primary"
              value={status?.backfetchEnabled ?? false}
              onChange={handleToggleBackfetch}
            />
          </Box>

          <Box gap="200" wrap="Wrap">
            {status && status.eventCount > 0 && (
              <Button
                size="300"
                variant="Critical"
                fill="Soft"
                outlined
                radii="300"
                onClick={handleDeleteIndex}
              >
                <Text size="T200">Delete index</Text>
              </Button>
            )}
          </Box>
        </Box>
      </Box>
    </Modal500>
  );
}
