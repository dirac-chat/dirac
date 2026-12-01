import { useCallback, useEffect } from 'react';
import { AsyncStatus, useAsyncCallback } from './useAsyncCallback';
import { useCommand } from '../../backend/hooks';

/** Where a room is reported, by what the homeserver offers. */
export const reportRoomPath = (roomId: string, unstable: boolean): string =>
  unstable
    ? `/_matrix/client/unstable/org.matrix.msc4151/rooms/${encodeURIComponent(roomId)}/report`
    : `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/report`;

/**
 * Where the account's homeserver takes reports of rooms (Matrix 1.13, or
 * MSC4151 before it), as a function of the room; `undefined` where it takes
 * none.
 */
export const useReportRoomSupported = (): ((roomId: string) => string) | undefined => {
  const command = useCommand();
  const [state, load] = useAsyncCallback(
    useCallback(async () => {
      const features = await command('homeserver.features', {});
      if (!features.reportRoom) return undefined;
      return (roomId: string) => reportRoomPath(roomId, features.reportRoomUnstable);
    }, [command])
  );

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  return state.status === AsyncStatus.Success ? state.data : undefined;
};
