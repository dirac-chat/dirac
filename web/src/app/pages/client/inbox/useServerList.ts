import { useCallback, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { BackendError } from '../../../../backend/client';
import { useAccount, useCommand } from '../../../../backend/hooks';
import { reasonOf } from '../../../features/explore-rooms/reason';
import { useBlockedMentionsKnown } from '../../../hooks/useBlockedMentions';
import { KeptRead, keptReadKey, useKeptRead } from '../../../hooks/useKeptRead';
import { ServerList, UNSUPPORTED, isReadingMore, withFirstPage, withNextPage } from './serverList';

const PAGE_SIZE = 30;
/** Until the app closes, or the account leaves it (`dropAccountQueries`). */
export const FOR_GOOD = Infinity;

/**
 * The homeserver's list of notifications with the pages read of it. It is
 * read when the page opens and when asked to, and again when other people's
 * mentions are blocked, since they decide what counts as a mention.
 */
export const useServerList = (
  mentions: boolean
): KeptRead<ServerList> & { readMore: () => void } => {
  const account = useAccount();
  const command = useCommand();
  const client = useQueryClient();
  const blocked = useBlockedMentionsKnown();
  const revision = blocked && [...blocked].sort().join(' ');
  // Its further pages are part of the answer, so that they come back with it.
  const [view, key] = useMemo(() => {
    const of = [account, 'notifications', mentions ? 'mentions' : 'all'];
    return [of, keptReadKey(of, revision)];
  }, [account, mentions, revision]);
  // A homeserver without such a list is asked once for each visit.
  const [unsupported, setUnsupported] = useState(false);

  const request = useCallback(
    (from?: string) =>
      command('notifications.list', { from, limit: PAGE_SIZE, onlyHighlights: mentions }),
    [command, mentions]
  );
  const read = async () => {
    try {
      const page = await request();
      return withFirstPage(client.getQueryData<ServerList>(key), page);
    } catch (error) {
      if (error instanceof BackendError && error.code === 'unsupported') return UNSUPPORTED;
      throw error;
    }
  };
  const kept = useKeptRead({
    view,
    revision,
    read,
    enabled: revision !== undefined && !unsupported,
    held: FOR_GOOD,
  });
  if (kept.data?.unsupported && kept.current && !kept.refreshing && !unsupported) {
    setUnsupported(true);
  }

  const readMore = useCallback(async () => {
    const now = client.getQueryData<ServerList>(key);
    if (now?.next === undefined || isReadingMore(now)) return;
    const since = now.next;
    // How old the list is goes by its first page.
    const change = (to: (list: ServerList) => ServerList) =>
      client.setQueryData<ServerList>(key, (list) => list && to(list), {
        updatedAt: client.getQueryState(key)?.dataUpdatedAt,
      });
    change((list) => ({ ...list, more: {} }));
    try {
      const page = await request(since);
      change((list) => withNextPage(list, page, since));
    } catch (error) {
      change((list) => ({ ...list, more: { problem: reasonOf(error) } }));
    }
  }, [client, key, request]);

  const { refetch } = kept;
  if (unsupported) {
    return {
      data: UNSUPPORTED,
      current: true,
      refreshing: false,
      loading: false,
      error: undefined,
      refetch: async () => undefined,
      readMore,
    };
  }
  return { ...kept, refetch, readMore };
};
