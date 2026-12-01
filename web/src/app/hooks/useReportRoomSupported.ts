import { useCallback, useEffect } from 'react';
import { AsyncStatus, useAsyncCallback } from './useAsyncCallback';
import { useCommand } from '../../backend/hooks';

/** Whether the account's homeserver takes reports of rooms (Matrix 1.13). */
export const useReportRoomSupported = (): boolean => {
  const command = useCommand();
  const [state, load] = useAsyncCallback(
    useCallback(async () => (await command('homeserver.features', {})).reportRoom, [command])
  );

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  return state.status === AsyncStatus.Success && state.data;
};
