import { useState, useCallback, useEffect } from 'react';
import { useCommand } from '../../../../backend/hooks';
import { AsyncState, AsyncStatus, useAsync } from '../../../hooks/useAsyncCallback';
import { EventContent, readDeveloperAccountData } from './developerData';

export function useDeveloperAccountData(expanded: boolean, roomId?: string) {
  const command = useCommand();
  const [list, setList] = useState<AsyncState<Map<string, EventContent>>>({
    status: AsyncStatus.Idle,
  });
  const load = useAsync(
    useCallback(() => readDeveloperAccountData(command, roomId), [command, roomId]),
    setList
  );

  // Each visit to the page reads a snapshot when the user expands the list.
  useEffect(() => {
    if (expanded) load().catch(() => undefined);
  }, [expanded, load]);

  const save = useCallback(
    async (type: string, content: EventContent) => {
      await command('account.setData', { roomId, type, content });
      // An initial /sync response may be cached by the homeserver. Show
      // the acknowledged write in the editor and list immediately.
      setList((current) => {
        const data = new Map(current.status === AsyncStatus.Success ? current.data : undefined);
        data.set(type, content);
        return { status: AsyncStatus.Success, data };
      });
    },
    [command, roomId]
  );

  return { list, save };
}
