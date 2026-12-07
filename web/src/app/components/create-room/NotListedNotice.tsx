import React, { useCallback, useMemo, useState } from 'react';
import { SetStateAction, atom } from 'jotai';
import { Box, Button, color, Icon, Icons, Spinner, Text } from 'folds';
import { boundAtomsOwnerAtom } from '../../state/hooks/useBindAtoms';
import { useAccount, useCommand } from '../../../backend/hooks';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useAlive } from '../../hooks/useAlive';
import {
  allowCallsForMembers,
  CallsNotAllowedError,
  listInSpace,
  NotListedError,
  Repairs,
  Unresolved,
} from './utils';

/**
 * Rooms whose form was closed with a repair left: their space did not take
 * them, or their members could not be let into their calls.
 */
const unlistedByOwnerAtom = atom<ReadonlyMap<string, Unresolved[]>>(new Map());
const NONE: Unresolved[] = [];

export const unlistedRoomsAtom = atom(
  // Each sign-in's own: the repairs a form of the account on the screen
  // left, never another account's.
  (get) => get(unlistedByOwnerAtom).get(get(boundAtomsOwnerAtom) ?? '') ?? NONE,
  (get, set, update: SetStateAction<Unresolved[]>) => {
    const owner = get(boundAtomsOwnerAtom) ?? '';
    const all = get(unlistedByOwnerAtom);
    const now = all.get(owner) ?? NONE;
    const next = typeof update === 'function' ? update(now) : update;
    set(unlistedByOwnerAtom, new Map(all).set(owner, next));
  }
);

/**
 * Keeps a repair for the sign-in whose form made it (`owner`, an
 * `atomsOwnerKey`), whichever account is on the screen when the form's
 * request comes back.
 */
export const keepUnlistedForAtom = atom(
  null,
  (get, set, { owner, failure }: { owner: string; failure: Unresolved }) => {
    const all = get(unlistedByOwnerAtom);
    set(unlistedByOwnerAtom, new Map(all).set(owner, [...(all.get(owner) ?? NONE), failure]));
  }
);

/**
 * Says that a room was created but is not in its space, and lists it there
 * again on request. Creating it again would make a second room.
 *
 * With `withCalls`, where no form shows the calls failure (the lobby, for a
 * room created after its form was closed), it also says when its members
 * could not be let into its calls, and repairs that on request. `onListed`
 * is said only once nothing is left to repair, so that listing it never
 * discards the calls repair.
 *
 * The repairs run one at a time (`Repairs`): a form that offers another
 * repair of the same room beside this notice passes its own `repairs`, with
 * `busy` while that one runs and `onBusy` to hear when this one does.
 */
export function NotListedNotice({
  error,
  onListed,
  withCalls = false,
  repairs: shared,
  busy = false,
  onBusy,
}: {
  error: Unresolved;
  onListed: (roomId: string) => void;
  withCalls?: boolean;
  repairs?: Repairs;
  busy?: boolean;
  onBusy?: (busy: boolean) => void;
}) {
  const command = useCommand();
  const userId = useAccount();
  const alive = useAlive();
  const unlisted = error instanceof NotListedError;
  const own = useMemo(
    () =>
      new Repairs({
        listing: error instanceof NotListedError,
        calls:
          error instanceof CallsNotAllowedError || (withCalls && error.callsError !== undefined),
      }),
    [error, withCalls]
  );
  const repairs = shared ?? own;
  const [listed, setListed] = useState(!unlisted);
  const [callsDone, setCallsDone] = useState(!repairs.needs('calls') || !withCalls);
  const [running, setRunning] = useState(false);
  const run = useCallback(
    async (repair: 'listing' | 'calls', work: () => Promise<void>) => {
      if (!repairs.begin(repair)) return;
      setRunning(true);
      onBusy?.(true);
      let succeeded = false;
      let failure: unknown;
      try {
        await work();
        succeeded = true;
      } catch (thrown) {
        failure = thrown;
        throw thrown;
      } finally {
        const open = repairs.end(repair, succeeded, failure);
        onBusy?.(false);
        if (alive()) {
          setRunning(false);
          if (succeeded && repair === 'listing') setListed(true);
          if (succeeded && repair === 'calls') setCallsDone(true);
          if (open) onListed(error.roomId);
        }
      }
    },
    [repairs, onBusy, alive, onListed, error.roomId]
  );
  const [state, list] = useAsyncCallback(
    useCallback(
      () =>
        run('listing', async () => {
          if (error instanceof NotListedError) {
            await listInSpace(command, error.parentId, error.roomId, userId);
          }
        }),
      [run, command, error, userId]
    )
  );
  const [callsState, allowCalls] = useAsyncCallback(
    useCallback(
      () => run('calls', () => allowCallsForMembers(command, error.roomId)),
      [run, command, error.roomId]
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
            disabled={running || busy}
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
            disabled={running || busy}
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
