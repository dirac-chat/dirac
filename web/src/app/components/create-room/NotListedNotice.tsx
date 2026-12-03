import React, { useCallback } from 'react';
import { atom } from 'jotai';
import { Box, Button, color, Icon, Icons, Spinner, Text } from 'folds';
import { useAccount, useCommand } from '../../../backend/hooks';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useAlive } from '../../hooks/useAlive';
import { listAgain, NotListedError } from './utils';

/** Rooms created after their form was closed that their space did not take. */
export const unlistedRoomsAtom = atom<NotListedError[]>([]);

/**
 * Says that a room was created but is not in its space, and lists it there
 * again on request. Creating it again would make a second room.
 */
export function NotListedNotice({
  error,
  onListed,
}: {
  error: NotListedError;
  onListed: (roomId: string) => void;
}) {
  const command = useCommand();
  const userId = useAccount();
  const alive = useAlive();
  const [state, list] = useAsyncCallback(
    useCallback(
      () => listAgain(command, error, userId, alive, onListed),
      [command, error, userId, alive, onListed]
    )
  );
  const listing = state.status === AsyncStatus.Loading;

  return (
    <Box data-testid="not-listed" direction="Column" gap="200" role="alert">
      <Box style={{ color: color.Critical.Main }} alignItems="Center" gap="200">
        <Icon src={Icons.Warning} filled size="100" />
        <Text size="T300" style={{ color: color.Critical.Main }}>
          <b>
            {state.status === AsyncStatus.Error && state.error instanceof Error
              ? `It is still not in the space. (${state.error.message})`
              : error.message}
          </b>
        </Text>
      </Box>
      <Button
        type="button"
        size="400"
        variant="Critical"
        fill="Soft"
        radii="400"
        disabled={listing}
        before={listing && <Spinner variant="Critical" fill="Soft" size="200" />}
        onClick={() => list().catch(() => undefined)}
      >
        <Text size="B400">Add It to the Space Again</Text>
      </Button>
    </Box>
  );
}
