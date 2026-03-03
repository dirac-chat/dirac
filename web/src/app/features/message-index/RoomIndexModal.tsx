import React, { useCallback, useEffect, useState } from 'react';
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
import { useRoomIndexStatus } from './useRoomIndexStatus';
import { getBackfillManager } from './BackfillManager';
import { getMessageIndexClient } from './MessageIndexClient';

type RoomIndexModalProps = {
  roomId: string;
  requestClose: () => void;
};

export function RoomIndexModal({ roomId, requestClose }: RoomIndexModalProps) {
  const mx = useMatrixClient();
  const { status, loading, refresh } = useRoomIndexStatus(roomId);
  const [backfilling, setBackfilling] = useState(false);
  const [backfillProgress, setBackfillProgress] = useState(0);
  const [backfillDone, setBackfillDone] = useState(false);

  const room = mx.getRoom(roomId);
  const roomName = room?.name ?? roomId;

  // Check if backfill is already running
  useEffect(() => {
    const manager = getBackfillManager(mx);
    if (manager.isRunning(roomId)) {
      setBackfilling(true);
    }
  }, [mx, roomId]);

  const startBackfillWithUi = useCallback(() => {
    const manager = getBackfillManager(mx);
    if (manager.isRunning(roomId)) return;

    setBackfilling(true);
    setBackfillDone(false);
    setBackfillProgress(0);

    manager
      .startBackfill(roomId, (indexed, done) => {
        setBackfillProgress(indexed);
        if (done) {
          setBackfilling(false);
          setBackfillDone(true);
          refresh();
        }
      })
      .catch(() => {
        setBackfilling(false);
      });
  }, [mx, roomId, refresh]);

  const handleToggleBackfetch = useCallback(
    async (enabled: boolean) => {
      const client = getMessageIndexClient();
      await client.setBackfetchEnabled(roomId, enabled);

      const manager = getBackfillManager(mx);
      if (enabled) {
        startBackfillWithUi();
      } else {
        manager.stopBackfill(roomId);
        setBackfilling(false);
      }

      refresh();
    },
    [mx, roomId, refresh, startBackfillWithUi]
  );

  const handleStartBackfill = useCallback(() => {
    startBackfillWithUi();
  }, [startBackfillWithUi]);

  const handleStopBackfill = useCallback(() => {
    const manager = getBackfillManager(mx);
    manager.stopBackfill(roomId);
    setBackfilling(false);
    refresh();
  }, [mx, roomId, refresh]);

  const handleDeleteIndex = useCallback(async () => {
    const manager = getBackfillManager(mx);
    manager.stopBackfill(roomId);
    setBackfilling(false);

    const client = getMessageIndexClient();
    await client.deleteRoomIndex(roomId);
    refresh();
  }, [mx, roomId, refresh]);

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
            <Text size="T400">
              {status
                ? `${status.eventCount} messages indexed${status.isBackwardComplete ? ' (fully indexed)' : ''}`
                : 'Not indexed yet'}
            </Text>
          )}
        </Box>

        {backfilling && (
          <Box direction="Column" gap="200">
            <Box alignItems="Center" gap="200">
              <Spinner size="200" variant="Secondary" />
              <Text size="T300">Backfetching... {backfillProgress} messages indexed</Text>
            </Box>
          </Box>
        )}

        {backfillDone && (
          <Text size="T300" priority="300">
            Backfetch complete.
          </Text>
        )}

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
            {!backfilling && (
              <Button
                size="300"
                variant="Primary"
                fill="Soft"
                outlined
                radii="300"
                onClick={handleStartBackfill}
              >
                <Text size="T200">Backfetch now</Text>
              </Button>
            )}
            {backfilling && (
              <Button
                size="300"
                variant="Critical"
                fill="Soft"
                outlined
                radii="300"
                onClick={handleStopBackfill}
              >
                <Text size="T200">Stop</Text>
              </Button>
            )}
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
