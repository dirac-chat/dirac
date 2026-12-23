import { useCallback, useState } from 'react';
import type { RoomPrefetch } from '../../../../backend/protocol.gen';
import { useAccount, useCommand, useSignIn } from '../../../../backend/hooks';
import { useKeptRead } from '../../../hooks/useKeptRead';
import { reasonOf } from '../useAct';

/** Whether pictures of one room are fetched ahead on this device. */
export const useRoomPrefetch = (roomId: string, offered: boolean) => {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const { data, error, refetch } = useKeptRead<RoomPrefetch>({
    view: [account, signIn ?? null, 'room-prefetch', roomId],
    enabled: offered,
    read: useCallback(() => command('prefetch.roomChoice', { roomId }), [command, roomId]),
  });
  // A choice shows at once, and until the app answers with it.
  const [chosen, setChosen] = useState<RoomPrefetch>();
  const [failed, setFailed] = useState<string>();
  const choose = (choice: RoomPrefetch) => {
    setChosen(choice);
    setFailed(undefined);
    command('prefetch.setRoomChoice', { roomId, choice })
      .catch((problem) => setFailed(reasonOf(problem)))
      .then(refetch)
      .finally(() => setChosen((now) => (now === choice ? undefined : now)));
  };
  return {
    choice: chosen ?? data,
    problem: failed ?? (error ? reasonOf(error) : undefined),
    choose,
  };
};
