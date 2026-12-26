import {
  hashKey,
  QueryClient,
  QueryKey,
  QueryObserverOptions,
  QueryObserverResult,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

/**
 * A read whose answer stays on screen while it is read again.
 *
 * - `view` is what the user chose to look at (the account, a room, a
 *   filter). A new view may show nothing until its first answer.
 * - `revision` is what makes the answer go out of date (a count that moved,
 *   a set of IDs, a stamp). A new revision reads again, and until that answer
 *   arrives the view's last answer stays: also in a view mounted again, since
 *   the answers live in the app's query cache.
 * - A read that fails keeps the last answer too; the error comes beside it.
 *
 * Nothing here can replace an answer with nothing for the same view: `data`
 * is the newest answer of `view` until a newer one exists
 * (`keptReadOptions`' placeholder and `keptAnswer`'s fallback).
 */
export type KeptReadOptions<T> = {
  view: readonly unknown[];
  revision?: unknown;
  /** `tell` shows a part of the answer that is there before all of it. */
  read: (tell: (part: T) => void) => Promise<T>;
  /** False while the read cannot be made yet: the last answer stays. */
  enabled?: boolean;
  /** Retries of a failed read before its error shows (none by default). */
  retry?: boolean | number;
  /**
   * How long an answer is fresh, in milliseconds: a view mounted again
   * within it reads nothing (by default every mount reads again). It may
   * depend on what the answer is.
   */
  fresh?: number | ((answer: T) => number);
  /** How long the answer is held once no view shows it, in milliseconds (5 minutes by default). */
  held?: number;
};

export type KeptRead<T> = {
  /** The newest answer of the view, kept while it is read again. */
  data: T | undefined;
  /** Whether `data` answers the current revision, read without error. */
  current: boolean;
  /** Whether the current revision is being read (again). */
  refreshing: boolean;
  /** Whether the view has no answer at all yet (and no error). */
  loading: boolean;
  /** Why the last read failed, shown beside `data`, never instead of it. */
  error: unknown;
  /** Reads the current revision again, keeping `data` meanwhile. */
  refetch: () => Promise<unknown>;
};

const ROOT = 'kept-read';

// Kept for each view: one can name a thousand rooms.
const viewHashes = new WeakMap<readonly unknown[], string>();
const viewHash = (view: readonly unknown[]): string => {
  const known = viewHashes.get(view);
  if (known !== undefined) return known;
  const hash = hashKey([view]);
  viewHashes.set(view, hash);
  return hash;
};

/** The newest answer of a view in the cache, whatever its revision, and when it came. */
const newestOfView = <T>(
  client: QueryClient,
  view: readonly unknown[]
): { data: T; at: number } | undefined => {
  const wanted = viewHash(view);
  let newest: { data: T; at: number } | undefined;
  client
    .getQueryCache()
    .findAll({
      queryKey: [ROOT],
      predicate: (query) => viewHash(query.queryKey[1] as readonly unknown[]) === wanted,
    })
    .forEach((query) => {
      if (query.state.data !== undefined && query.state.dataUpdatedAt > (newest?.at ?? -1)) {
        newest = { data: query.state.data as T, at: query.state.dataUpdatedAt };
      }
    });
  return newest;
};

/** The newest answer of a view in the cache, whatever its revision. */
export const latestOfView = <T>(client: QueryClient, view: readonly unknown[]): T | undefined =>
  newestOfView<T>(client, view)?.data;

export const keptReadKey = (view: readonly unknown[], revision: unknown): QueryKey => [
  ROOT,
  view,
  revision ?? null,
];

/**
 * Evicts superseded revisions for `view` once a newer revision holds data,
 * keeping the active newest entry and any actively observed entries intact.
 */
const evictSupersededOfView = (
  client: QueryClient,
  view: readonly unknown[],
  keepKeyHash: string
): void => {
  const wanted = viewHash(view);
  const cache = client.getQueryCache();
  const matches = cache.findAll({
    queryKey: [ROOT],
    predicate: (query) => viewHash(query.queryKey[1] as readonly unknown[]) === wanted,
  });
  const kept = matches.find((query) => query.queryHash === keepKeyHash);
  if (!kept || kept.state.data === undefined) return;
  matches.forEach((query) => {
    if (query.queryHash === keepKeyHash) return;
    if (query.getObserversCount() > 0) return;
    if (query.state.dataUpdatedAt > kept.state.dataUpdatedAt) return;
    cache.remove(query);
  });
};

const watchedClients = new WeakSet<QueryClient>();

const ensureEvictionListener = (client: QueryClient): void => {
  if (watchedClients.has(client)) return;
  watchedClients.add(client);
  client.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'success') return;
    const { query } = event;
    if (query.queryKey[0] !== ROOT || !Array.isArray(query.queryKey[1])) return;
    evictSupersededOfView(client, query.queryKey[1], query.queryHash);
  });
};

/** The query options of a kept read, for `useQuery` or a `QueryObserver`. */
export const keptReadOptions = <T>(
  client: QueryClient,
  { view, revision, read, enabled = true, retry = false, fresh, held }: KeptReadOptions<T>
): QueryObserverOptions<T, Error, T, T, QueryKey> => {
  ensureEvictionListener(client);
  const queryKey = keptReadKey(view, revision);
  const staleTime =
    typeof fresh === 'function'
      ? ({ state }: { state: { data: T | undefined } }) =>
          state.data === undefined ? 0 : fresh(state.data)
      : fresh;
  return {
    queryKey,
    queryFn: () => read((part) => client.setQueryData<T>(queryKey, part)),
    enabled,
    retry,
    ...(staleTime !== undefined ? { staleTime } : {}),
    ...(held !== undefined ? { gcTime: held } : {}),
    // What makes an answer old is its revision, not the window's focus.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // The view's newest answer, whatever revision it was read for. (`T` is
    // never a function here: answers are data.)
    placeholderData: (() => latestOfView<T>(client, view)) as QueryObserverOptions<
      T,
      Error,
      T,
      T,
      QueryKey
    >['placeholderData'],
  };
};

/** What a kept read shows, from its query's result. */
export const keptAnswer = <T>(
  client: QueryClient,
  view: readonly unknown[],
  result: QueryObserverResult<T>
): KeptRead<T> => {
  // The view's newest answer: also when the revision is one asked before,
  // whose own answer in the cache is older than what is shown.
  const newest = newestOfView<T>(client, view);
  const own = result.isPlaceholderData ? undefined : result.data;
  const ownIsNewest = own !== undefined && result.dataUpdatedAt >= (newest?.at ?? -1);
  const data = ownIsNewest ? own : newest?.data ?? own;
  return {
    data,
    current: result.status === 'success' && ownIsNewest,
    refreshing: result.isFetching,
    loading: data === undefined && !result.error,
    error: result.error ?? undefined,
    refetch: () => result.refetch(),
  };
};

export const useKeptRead = <T>(options: KeptReadOptions<T>): KeptRead<T> => {
  const client = useQueryClient();
  const result = useQuery<T, Error, T, QueryKey>(keptReadOptions(client, options));
  return keptAnswer(client, options.view, result);
};

/** Several kept reads at once, however many there are; each as `useKeptRead` has it. */
export const useKeptReads = <T>(reads: ReadonlyArray<KeptReadOptions<T>>): KeptRead<T>[] => {
  const client = useQueryClient();
  const results = useQueries({ queries: reads.map((read) => keptReadOptions(client, read)) });
  return reads.map((read, index) =>
    keptAnswer(client, read.view, results[index] as QueryObserverResult<T>)
  );
};
