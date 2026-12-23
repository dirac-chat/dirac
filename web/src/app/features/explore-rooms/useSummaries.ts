import { useAccount, useCommand, useSignIn } from '../../../backend/hooks';
import { useKeptReads } from '../../hooks/useKeptRead';
import { ListedRoom } from './listing';
import { RoomAddress } from './roomAddress';
import { summaryReaderOf } from './roomSummary';

const FRESH_MS = 60 * 60 * 1000;

/**
 * What the homeserver tells of rooms, by their addresses, in the same order;
 * `undefined` for a room it has not told of, or cannot.
 */
export const useSummaries = (rooms: readonly RoomAddress[]): Array<ListedRoom | undefined> => {
  const account = useAccount();
  const signIn = useSignIn();
  const command = useCommand();
  return useKeptReads(
    rooms.map(({ address, via }) => ({
      view: [account, 'room-summary', address, ...via],
      read: () =>
        summaryReaderOf(`${account} ${signIn ?? ''}`).read(
          (params) => command('raw.request', params),
          address,
          via
        ),
      fresh: FRESH_MS,
      held: Infinity,
    }))
  ).map(({ data }) => data);
};
