import { StateEvent } from '../../../types/matrix/room';
import { StateContent } from '../../utils/homeserverState';
import { getRoomPermissionsAPI } from '../../hooks/useRoomPermissions';
import type { IPowerLevels } from '../../hooks/usePowerLevels';
import type { ListedRoom } from './spaceTree';
import type { Move, OrderChange } from './arrange';
import { JoinRules, MoveIO, moveRoom } from './moveRoom';

/** What is known of a room about to move. */
export type MovedRoom = { joined: boolean; joinRule: ListedRoom['joinRule'] };

/**
 * Writes one move. Whatever moves, and wherever to, goes through `moveRoom`:
 * a group's new place can take new orders in several spaces, one after the
 * other.
 */
export const writeMove = async (
  io: MoveIO,
  move: Move,
  changes: readonly OrderChange[],
  room: MovedRoom,
  run: typeof moveRoom = moveRoom
): Promise<void> => {
  if (move.from !== move.to) {
    await run(io, {
      roomId: move.roomId,
      from: move.from,
      to: move.to,
      ...room,
      orders: [...changes],
    });
    return;
  }
  // The space above the group that moves goes first.
  const spaces = [...new Set(changes.map(({ parentId }) => parentId))].sort(
    (a, b) => Number(b === move.from) - Number(a === move.from)
  );
  await spaces.reduce(async (before, parentId) => {
    await before;
    const orders = changes.filter((change) => change.parentId === parentId);
    const own = orders.find(({ roomId }) => roomId === move.roomId) ?? orders[0];
    await run(io, { roomId: own.roomId, from: parentId, to: parentId, ...room, orders });
  }, Promise.resolve());
};

/** What a move reads and writes, at the homeserver. */
export const moveIO = ({
  read,
  write,
  founders,
  name,
  userId,
}: {
  read: (roomId: string, type: string, stateKey: string) => Promise<StateContent | undefined>;
  write: (
    roomId: string,
    type: string,
    stateKey: string,
    content: StateContent
  ) => Promise<unknown>;
  /** Those who stand above every level; `undefined` while that is not known. */
  founders: (roomId: string) => Promise<Set<string> | undefined>;
  name: (roomId: string) => string;
  userId: string;
}): MoveIO => ({
  readChild: (spaceId, roomId) => read(spaceId, StateEvent.SpaceChild, roomId),
  writeChild: (spaceId, roomId, content) => write(spaceId, StateEvent.SpaceChild, roomId, content),
  readJoinRules: (roomId) =>
    read(roomId, StateEvent.RoomJoinRules, '') as Promise<JoinRules | undefined>,
  writeJoinRules: (roomId, content) => write(roomId, StateEvent.RoomJoinRules, '', content),
  mayChange: async (roomId, type) => {
    const levels = await read(roomId, StateEvent.RoomPowerLevels, '');
    const above = await founders(roomId);
    if (above?.has(userId)) return true;
    if (!levels) return undefined;
    const may = getRoomPermissionsAPI(new Set(), levels as IPowerLevels).stateEvent(type, userId);
    // Without knowing who stands above the levels, only a yes is sure.
    return may || (above ? false : undefined);
  },
  name,
});
