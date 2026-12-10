import { useState, useCallback, useEffect, useMemo } from 'react';
import { useAccount, useCommand, useStreamItems, useStreamStatus } from '../../../../backend/hooks';
import { AsyncState, AsyncStatus, nextAsyncState, useAsync } from '../../../hooks/useAsyncCallback';
import { EventContent, isEventContent, readDeveloperAccountData } from './developerData';

export function useDeveloperAccountData(expanded: boolean, roomId?: string) {
  const account = useAccount();
  const command = useCommand();
  // Keep the stream open when the list is collapsed or an editor is open.
  // This also keeps local write acknowledgments until sync catches up.
  const entries = useStreamItems('accountDataEvents', { roomId }, account);
  const status = useStreamStatus('accountDataEvents', { roomId }, account);
  const [fallback, setFallback] = useState<AsyncState<Map<string, EventContent>>>({
    status: AsyncStatus.Idle,
  });
  const load = useAsync(
    useCallback(() => readDeveloperAccountData(command, roomId), [command, roomId]),
    useCallback(
      (next: AsyncState<Map<string, EventContent>>) =>
        setFallback((last) => nextAsyncState(last, next)),
      []
    )
  );
  useEffect(() => {
    if (expanded && status === 'ended') load().catch(() => undefined);
  }, [expanded, load, status]);

  const data = useMemo(() => {
    const result = new Map<string, EventContent>();
    entries.forEach(({ type, content }) => {
      if (isEventContent(content)) result.set(type, content);
    });
    return result;
  }, [entries]);
  // While the stream opens again, what it held stays shown.
  let list: AsyncState<Map<string, EventContent>> = {
    status: AsyncStatus.Loading,
    previous: entries.length > 0 ? data : undefined,
  };
  if (status === 'ready') list = { status: AsyncStatus.Success, data };
  if (status === 'ended') list = fallback;

  const save = useCallback(
    async (type: string, content: EventContent) => {
      await command('account.setData', { roomId, type, content });
    },
    [command, roomId]
  );

  return { list, save };
}
