import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAccount, useCommand, useReadStreamValue } from '../../../backend/hooks';
import type { JsonValue } from '../../../backend/protocol.gen';
import { StateEvent } from '../../../types/matrix/room';
import { privilegedCreators, useRoomsDetails, roomPermissions } from '../../hooks/useRoomDetails';
import { useAlive } from '../../hooks/useAlive';
import { homeserverStateReader } from '../../utils/homeserverState';
import type { SpaceGroup } from './spaceTree';
import { Move, stepMove } from './arrange';
import { followsSpaces } from './moveRoom';
import { createMoves } from './moves';
import { MovedRoom, moveIO, writeMove } from './writeMove';

/** A room or a group that can be moved. */
export type Movable = Pick<Move, 'roomId' | 'from' | 'group'>;

/** What the account knows of a room, for moving it. */
export type KnownRoom = MovedRoom & { name: string };

export type Arranging = {
  on: boolean;
  /** Done was pressed, and what is not saved yet is waited for. */
  leaving: boolean;
  /** Why the last move failed. */
  problem?: string;
  /** The page's groups with the moves made so far. */
  groups: readonly SpaceGroup[];
  start: () => void;
  finish: () => void;
  move: (move: Move) => boolean;
  /** The move an arrow of it makes; `undefined` where it leads nowhere. */
  step: (what: Movable, down: boolean) => Move | undefined;
  /** Whether it may be put into the group of another space. */
  mayLeave: (what: Movable) => boolean;
  /** What is being dragged: more is looked up about it. */
  hold: (what: Movable | undefined) => void;
};

/**
 * Arranging the rooms of a page: from "Arrange" to "Done", every move shows at
 * once and is saved after the one before it.
 */
export const useArranging = ({
  groups,
  may,
  known,
}: {
  groups: readonly SpaceGroup[];
  /** Whether the account may change what a space lists. */
  may: (spaceId: string) => boolean;
  known: (roomId: string) => KnownRoom;
}): Arranging => {
  const command = useCommand();
  const account = useAccount();
  const readValue = useReadStreamValue();
  const alive = useAlive();
  const [on, setOn] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [held, setHeld] = useState<Movable>();
  const [version, setVersion] = useState(0);
  const latest = useRef({ may, known });
  latest.current = { may, known };

  const io = useMemo(
    () =>
      moveIO({
        read: homeserverStateReader(command),
        write: (roomId, type, stateKey, content) =>
          command('room.setState', { roomId, type, stateKey, content: content as JsonValue }),
        founders: async (roomId) => {
          const details = await readValue('room', { roomId }, account);
          return details?.version ? privilegedCreators(details) : undefined;
        },
        name: (roomId) => latest.current.known(roomId).name,
        userId: account,
      }),
    [command, readValue, account]
  );
  // The moves outlive a new `io`, which only a new account brings: the page is
  // another one then.
  const [moves] = useState(() =>
    createMoves({
      write: (move, changes) => {
        const { joined, joinRule } = latest.current.known(move.roomId);
        return writeMove(io, move, changes, { joined, joinRule });
      },
      may: (spaceId) => latest.current.may(spaceId),
      changed: () => {
        if (alive()) setVersion((count) => count + 1);
      },
    })
  );
  const shown = useMemo(() => {
    moves.see(groups);
    return moves.shown();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moves, groups, version]);

  // A room that only members of its spaces may join takes that along into
  // another space: only for the few that could go now is it looked up whether
  // the account may change it.
  const asked = useMemo(() => {
    if (!on) return [];
    const ids = shown.flatMap(({ rooms }) =>
      rooms?.length ? [rooms[0].roomId, rooms[rooms.length - 1].roomId] : []
    );
    if (held && !held.group) ids.push(held.roomId);
    return [...new Set(ids)].filter((roomId) => {
      const { joined, joinRule } = known(roomId);
      return joined && followsSpaces(joinRule);
    });
  }, [on, shown, held, known]);
  const details = useRoomsDetails(asked);

  const mayLeave = useCallback(
    ({ roomId, group }: Movable) => {
      if (group) return false;
      const { joined, joinRule } = known(roomId);
      if (!followsSpaces(joinRule)) return joined || joinRule !== undefined;
      const own = details.get(roomId);
      return joined && !!own && roomPermissions(own).stateEvent(StateEvent.RoomJoinRules, account);
    },
    [known, details, account]
  );
  const step = useCallback(
    (what: Movable, down: boolean) =>
      stepMove(shown, what, down, { may, mayLeave: mayLeave(what) }),
    [shown, may, mayLeave]
  );

  const start = useCallback(() => setOn(true), []);
  const finish = useCallback(async () => {
    setLeaving(true);
    const saved = await moves.whenSaved();
    if (!alive()) return;
    setLeaving(false);
    // What went wrong is read here, above the rooms.
    if (saved) setOn(false);
  }, [moves, alive]);
  const move = useCallback((next: Move) => moves.add(next), [moves]);

  const { problem } = moves.view();
  // The right to arrange can be taken away meanwhile.
  const possible = groups.some(({ spaceId, rooms }) => rooms && may(spaceId));
  useEffect(() => {
    if (on && !possible) setOn(false);
  }, [on, possible]);

  return {
    on: on && possible,
    leaving,
    problem,
    groups: shown,
    start,
    finish,
    move,
    step,
    mayLeave,
    hold: setHeld,
  };
};
