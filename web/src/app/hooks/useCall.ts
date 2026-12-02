import { RoomCall } from '../../backend/protocol.gen';
import { useRoomSummary } from './useRooms';

/** The room's running call, from its members' call membership; `undefined` when none runs. */
export const useRoomCall = (roomId: string): RoomCall | undefined => useRoomSummary(roomId)?.call;
