import { useCallback, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAccount, useCommand } from '../../../backend/hooks';
import { KeptRead, keptReadKey, useKeptRead } from '../../hooks/useKeptRead';
import {
  Listing,
  isReadingMore,
  listingRequest,
  readPage,
  withFirstPage,
  withNextPage,
} from './listing';
import { Asked, placeId } from './place';
import { reasonOf } from '../../utils/reasonOf';
import { Network, networksIn } from './tabs';

const FRESH_MS = 5 * 60 * 1000;
/** Until the app closes, or the account leaves it (`dropAccountQueries`). */
const FOR_GOOD = Infinity;

/** A server's list for one search: all the pages read of it, and the way to the next. */
export const useListing = (
  { server, instance }: { server: string; instance?: string },
  { term, kind }: Asked
): KeptRead<Listing> & { readMore: () => void } => {
  const account = useAccount();
  const command = useCommand();
  const client = useQueryClient();
  // Its further pages are part of the answer, so that they come back with it.
  const [view, key] = useMemo(() => {
    const of = [account, 'public-rooms', placeId({ server, instance }), term, kind ?? ''];
    return [of, keptReadKey(of, undefined)];
  }, [account, server, instance, term, kind]);
  const request = useCallback(
    async (since?: string) =>
      readPage(
        await command('raw.request', listingRequest({ server, instance }, { term, kind }, since))
      ),
    [command, server, instance, term, kind]
  );

  const read = async () => {
    const page = await request();
    return withFirstPage(client.getQueryData<Listing>(key), page);
  };
  const kept = useKeptRead({ view, read, fresh: FRESH_MS, held: FOR_GOOD });

  const readMore = useCallback(async () => {
    const now = client.getQueryData<Listing>(key);
    if (now?.next === undefined || isReadingMore(now)) return;
    const since = now.next;
    // How old the list is goes by its first page.
    const change = (to: (listing: Listing) => Listing) =>
      client.setQueryData<Listing>(key, (listing) => listing && to(listing), {
        updatedAt: client.getQueryState(key)?.dataUpdatedAt,
      });
    change((listing) => ({ ...listing, more: {} }));
    try {
      const page = await request(since);
      change((listing) => withNextPage(listing, page, since));
    } catch (error) {
      change((listing) => ({ ...listing, more: { problem: reasonOf(error) } }));
    }
  }, [client, key, request]);
  return { ...kept, readMore };
};

/** The networks behind the account's homeserver, asked for once. */
export const useNetworks = (): Network[] | undefined => {
  const account = useAccount();
  const command = useCommand();
  return useKeptRead({
    view: [account, 'networks'],
    read: async () => {
      try {
        const path = '/_matrix/client/v3/thirdparty/protocols';
        return networksIn(await command('raw.request', { method: 'GET', path }));
      } catch {
        return [];
      }
    },
    fresh: FOR_GOOD,
    held: FOR_GOOD,
  }).data;
};
