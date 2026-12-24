import { useEffect, useState } from 'react';
import { useCommand } from '../../backend/hooks';

/**
 * Whether the room's members who left are being loaded, which `wanted` starts:
 * the member list is asked for without them, so a view of them has to ask.
 * They come into the room's members as any other. Where they cannot be loaded,
 * the view shows those known.
 */
export const useDepartedMembers = (roomId: string, wanted: boolean): boolean => {
  const command = useCommand();
  const [loadedFor, setLoadedFor] = useState<string>();
  useEffect(() => {
    if (!wanted) return undefined;
    let gone = false;
    command('room.loadDeparted', { roomId })
      .catch((error) => {
        console.warn('[useDepartedMembers] Could not load who left:', error);
      })
      .finally(() => {
        if (!gone) setLoadedFor(roomId);
      });
    return () => {
      gone = true;
    };
  }, [command, roomId, wanted]);
  return wanted && loadedFor !== roomId;
};
