import { useEffect, useState } from 'react';
import { OldCallServer, RoomCall } from '../../backend/protocol.gen';
import { useRoomSummary } from './useRooms';

/** The room's running call, from its members' call membership; `undefined` when none runs. */
export const useRoomCall = (roomId: string): RoomCall | undefined => useRoomSummary(roomId)?.call;

/** What asks the running call for its old call servers: its bridge. */
export type OldServersAsker = { oldServers: () => Promise<OldCallServer[]> };

/**
 * The devices in the running call whose call server only older versions of
 * Element Call get media through: the one in the app gets none from them.
 * Asked of the call itself (`call`), again whenever someone joins or leaves
 * the room's call; none without a call.
 */
export const useOldCallServers = (
  roomId: string,
  call: OldServersAsker | undefined
): OldCallServer[] => {
  const members = useRoomCall(roomId)?.members ?? [];
  const who = members.map((member) => `${member.userId}|${member.deviceId}`).join(',');
  const [found, setFound] = useState<OldCallServer[]>([]);

  useEffect(() => {
    if (!call || who === '') {
      setFound([]);
      return undefined;
    }
    let current = true;
    call.oldServers().then(
      (servers) => {
        if (current) setFound(servers);
      },
      () => {
        if (current) setFound([]);
      }
    );
    return () => {
      current = false;
    };
  }, [call, who]);

  return found;
};
