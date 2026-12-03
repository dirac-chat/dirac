import React, { useCallback, useRef, useState } from 'react';
import { atom } from 'jotai';
import { Box, Button, color, Icon, Icons, Spinner, Text } from 'folds';
import { useAccount, useCommand } from '../../../backend/hooks';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useAlive } from '../../hooks/useAlive';
import { afterRepair, allowCallsForMembers, listAgain, NotListedError } from './utils';

/** Rooms created after their form was closed that their space did not take. */
export const unlistedRoomsAtom = atom<NotListedError[]>([]);

/**
 * Says that a room was created but is not in its space, and lists it there
 * again on request. Creating it again would make a second room.
 *
 * With `withCalls`, where no form shows the calls failure (the lobby, for a
 * room created after its form was closed), it also says when its members
 * could not be let into its calls, and repairs that on request. `onListed`
 * is said only once nothing is left to repair, so that listing it never
 * discards the calls repair.
 */
export function NotListedNotice({
  error,
  onListed,
  withCalls = false,
}: {
  error: NotListedError;
  onListed: (roomId: string) => void;
  withCalls?: boolean;
}) {
  const command = useCommand();
  const userId = useAccount();
  const alive = useAlive();
  const left = useRef({ listing: true, calls: withCalls && error.callsError !== undefined });
  const [listed, setListed] = useState(false);
  const [callsDone, setCallsDone] = useState(!left.current.calls);
  const done = useCallback(
    (repair: 'listing' | 'calls') => {
      const next = afterRepair(left.current, repair);
      left.current = next.left;
      if (repair === 'listing') setListed(true);
      else setCallsDone(true);
      if (next.open) onListed(error.roomId);
    },
    [error.roomId, onListed]
  );
  const [state, list] = useAsyncCallback(
    useCallback(
      () => listAgain(command, error, userId, alive, () => done('listing')),
      [command, error, userId, alive, done]
    )
  );
  const [callsState, allowCalls] = useAsyncCallback(
    useCallback(
      () =>
        allowCallsForMembers(command, error.roomId).then(() => {
          if (alive()) done('calls');
        }),
      [command, error.roomId, alive, done]
    )
  );
  const listing = state.status === AsyncStatus.Loading;
  const allowing = callsState.status === AsyncStatus.Loading;
  const callsMessage =
    callsState.status === AsyncStatus.Error && callsState.error instanceof Error
      ? callsState.error.message
      : error.callsError?.message;

  return (
    <Box data-testid="not-listed" direction="Column" gap="200" role="alert">
      {!listed && (
        <>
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
        </>
      )}
      {!callsDone && (
        <>
          <Box style={{ color: color.Critical.Main }} alignItems="Center" gap="200">
            <Icon src={Icons.Warning} filled size="100" />
            <Text size="T300" style={{ color: color.Critical.Main }}>
              <b>Its members cannot join its calls yet: {callsMessage}</b>
            </Text>
          </Box>
          <Button
            type="button"
            size="400"
            variant="Critical"
            fill="Soft"
            radii="400"
            disabled={allowing}
            before={allowing && <Spinner variant="Critical" fill="Soft" size="200" />}
            onClick={() => allowCalls().catch(() => undefined)}
          >
            <Text size="B400">Let Members Join Calls</Text>
          </Button>
        </>
      )}
    </Box>
  );
}
