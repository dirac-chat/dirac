import { useMemo } from 'react';
import { useAccount, useCommand, useReplica, useSignIn } from '../../../backend/hooks';
import type { JsonValue } from '../../../backend/protocol.gen';
import type { StreamStore } from '../../../backend/replica';
import { homeserverStateReader } from '../../utils/homeserverState';
import { getMxIdServer } from '../../utils/matrix';
import type { CreateIO } from './create';

/** How long a room that was made can take to reach the list of rooms. */
const ARRIVAL_MS = 15_000;

const until = (store: StreamStore, there: () => boolean): Promise<void> =>
  new Promise((resolve) => {
    if (there()) {
      resolve();
      return;
    }
    let stop = () => {};
    const timer = window.setTimeout(() => stop(), ARRIVAL_MS);
    const unsubscribe = store.subscribe(() => there() && stop());
    stop = () => {
      window.clearTimeout(timer);
      unsubscribe();
      resolve();
    };
  });

/** What making a room asks of the homeserver, for the account on the screen. */
export const useCreateIO = (): CreateIO => {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const replica = useReplica();
  return useMemo(
    () => ({
      read: homeserverStateReader(command),
      write: (roomId, type, stateKey, content) =>
        command('room.setState', { roomId, type, stateKey, content: content as JsonValue }),
      writeNew: (roomId, type, content) =>
        command('raw.request', {
          method: 'PUT',
          path: `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(
            type
          )}/`,
          body: content as JsonValue,
        }),
      via: (roomId) => command('room.via', { roomId }),
      create: (request) => command('room.create', { request }),
      arrived: (roomId) => {
        const rooms = replica.store('rooms', {}, account, signIn);
        return until(rooms, () => rooms.get(roomId)?.membership === 'joined');
      },
      server: getMxIdServer(account) ?? '',
    }),
    [command, account, signIn, replica]
  );
};
