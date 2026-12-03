import { useEffect, useState } from 'react';
import { OldCallServer, RoomCall } from '../../backend/protocol.gen';
import { useAccount, useBackend } from '../../backend/hooks';
import { useRoomSummary } from './useRooms';

/** The room's running call, from its members' call membership; `undefined` when none runs. */
export const useRoomCall = (roomId: string): RoomCall | undefined => useRoomSummary(roomId)?.call;

/**
 * The devices in the room's call whose call server only older versions of
 * Element Call get media through: the one in the app gets none from them.
 * Asked again whenever someone joins or leaves, while `asking`.
 */
export const useOldCallServers = (roomId: string, asking: boolean): OldCallServer[] => {
  const backend = useBackend();
  const account = useAccount();
  const members = useRoomCall(roomId)?.members ?? [];
  const who = members.map((member) => `${member.userId}|${member.deviceId}`).join(',');
  const [found, setFound] = useState<OldCallServer[]>([]);

  useEffect(() => {
    if (!asking || who === '') {
      setFound([]);
      return undefined;
    }
    let current = true;
    backend.request('call.oldServers', { roomId }, account).then(
      (servers) => {
        if (current) setFound(servers.members);
      },
      () => {
        if (current) setFound([]);
      }
    );
    return () => {
      current = false;
    };
  }, [backend, account, roomId, asking, who]);

  return found;
};
