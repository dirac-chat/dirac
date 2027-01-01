// One page of a message search: of the homeserver, which searches the rooms
// that are not encrypted, or of this device's index of those that are.
import { useMemo } from 'react';
import { RunCommand, useAccount, useCommand, useReplica, useSignIn } from '../../../backend/hooks';
import type { IndexState, SearchFilter, SearchOrder } from '../../../backend/protocol.gen';
import { ChangeWatch, readPublicSearchPage, recheckPublicHits } from './publicSearch';
import { watchChanges } from './changeWatch';
import {
  ReactionSearchFilter,
  SearchEvent,
  StaleSearchReply,
  hasKinds,
  reactionPredicates,
  stampHolds,
  useSearchIndexEnabled,
  useSearchIndexStateRef,
} from './searchIndex';
import type { RoomFindings, FoundMessage, FoundPage } from './searchResults';
import { withStoredProfiles } from './searchProfiles';
import { resultChanged } from './usePublicSearchChanges';

/** Orders both searches know; the newest first unless another is asked for. */
export const SearchOrderBy = { Recent: 'recent', Rank: 'rank' } as const;
/** An order that only the index knows. */
export const SearchOrderOldest = 'oldest';

export type SearchProfile = { displayname?: string; avatar_url?: string };

export type SearchContext = {
  events_before: SearchEvent[];
  events_after: SearchEvent[];
  /** What people were called, by user ID. */
  profile_info: Record<string, SearchProfile>;
};

export type MessageSearchParams = {
  /** Whose search: the homeserver's, or the index's. */
  kind: 'unencrypted' | 'encrypted';
  term?: string;
  order?: string;
  rooms: string[];
  senders?: string[];
  ignoredSenders?: string[];
  mentionedUserIds?: string[];
  domains?: string[];
  reactions?: ReactionSearchFilter;
  mentionedUser?: boolean;
  mentionedRoom?: boolean;
  hasTypes?: string[];
  afterTs?: number;
  beforeTs?: number;
};

const PAGE = 20;

/** `fields` without those that say nothing. */
const told = <T extends object>(fields: T): Partial<T> =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) =>
      Array.isArray(value) ? value.length > 0 : value !== undefined && value !== false
    )
  ) as Partial<T>;

/** What narrows a search beside its words, its rooms and who is ignored. */
const narrowing = (params: MessageSearchParams) =>
  told({
    senders: params.senders,
    mentionsMe: params.mentionedUser,
    mentionsRoom: params.mentionedRoom,
    mentioned: params.mentionedUserIds,
    domains: params.domains,
    has: hasKinds(params.hasTypes),
    reactions: reactionPredicates(params.reactions),
    after: params.afterTs,
    before: params.beforeTs,
  });

/** What the index is asked for. */
export const indexFilter = (params: MessageSearchParams): SearchFilter => ({
  rooms: params.rooms,
  terms: params.term ?? '',
  ...told({ excludedSenders: params.ignoredSenders }),
  ...narrowing(params),
});

/** Whether the history of one of these rooms is still being fetched into the index. */
export const historyFilling = (state: IndexState | undefined, rooms: string[]): boolean => {
  const asked = new Set(rooms);
  return !!state?.rooms.some(
    ({ roomId, history }) => asked.has(roomId) && (history === 'fetching' || history === 'retrying')
  );
};

/** How many results there are, as far as they were read. */
export const resultCountText = (rows: number, more: boolean): string => {
  if (more) return `${rows}+ results`;
  return rows === 1 ? '1 result' : `${rows} results`;
};

const grouped = (items: FoundMessage[]): RoomFindings[] => {
  const groups: RoomFindings[] = [];
  items.forEach((item) => {
    const roomId = item.event.room_id;
    const last = groups[groups.length - 1];
    if (last?.roomId === roomId) last.messages.push(item);
    else groups.push({ roomId, messages: [item] });
  });
  return groups;
};

/** The words of a search as they stand in a message: a phrase is searched in quotation marks. */
const searchedWords = (term = ''): string[] =>
  term
    .split(/\s+/)
    .map((word) => word.replace(/^["“”„«»]+|["“”„«»]+$/g, ''))
    .filter((word) => word !== '');

const indexOrder = (order?: string): SearchOrder =>
  order === SearchOrderBy.Rank || order === SearchOrderOldest ? order : 'newest';

const readIndexPage = async (
  command: RunCommand,
  params: MessageSearchParams,
  stateNow: () => IndexState | undefined,
  cursor?: string,
  signal?: AbortSignal
): Promise<FoundPage> => {
  // Told before the page is read: a room that is done meanwhile has the
  // search asked once more, rather than once too few.
  const filling = historyFilling(stateNow(), params.rooms);
  const page = await command('search.messages', {
    ...indexFilter(params),
    order: indexOrder(params.order),
    limit: PAGE,
    cursor,
  });
  signal?.throwIfAborted();
  if (!stampHolds(page.stamp, stateNow())) throw new StaleSearchReply();
  const items = page.results.map(
    ({ event, reactions, editedBy }): FoundMessage => ({
      rank: 0,
      event: event as unknown as SearchEvent,
      context: { events_before: [], events_after: [], profile_info: {} },
      indexed: { reactions, editedBy },
    })
  );
  const groups = await withStoredProfiles(command, grouped(items));
  signal?.throwIfAborted();
  return { next: page.next, highlights: searchedWords(params.term), rooms: groups, filling };
};

const readHomeserverPage = async (
  command: RunCommand,
  params: MessageSearchParams,
  me: string,
  watch: ChangeWatch,
  cursor?: string,
  signal?: AbortSignal
): Promise<FoundPage> => {
  const { term, order, rooms, senders, ignoredSenders } = params;
  const page = await readPublicSearchPage(
    command,
    { rooms, senders, term, order, ignoredSenders, me, filters: params },
    cursor,
    signal,
    watch
  );
  signal?.throwIfAborted();
  const items = (page.results ?? []).map(
    ({ rank, result, context, editId, edited }): FoundMessage => ({
      rank,
      event: result,
      context: {
        events_before: context?.events_before ?? [],
        events_after: context?.events_after ?? [],
        profile_info: context?.profile_info ?? {},
      },
      ...(editId ? { editId } : {}),
      ...(edited ? { edited } : {}),
    })
  );
  const named = await withStoredProfiles(command, grouped(items));
  signal?.throwIfAborted();
  // Up to where the results are checked is noted before what changed is read
  // again: a change that comes meanwhile is still to be looked at.
  const checked = page.since ?? {};
  const seen = Object.fromEntries(
    Object.keys(checked).map((roomId) => [roomId, watch.seq(roomId)])
  );
  const groups = await recheckPublicHits(
    command,
    named,
    (item, roomId) => resultChanged(item, watch.since(roomId, checked[roomId] ?? 0), true),
    term ?? ''
  );
  signal?.throwIfAborted();
  return {
    next: page.next_batch,
    highlights: page.highlights ?? [],
    rooms: groups,
    seen,
    reached: page.reached,
    bounded: page.bounded,
  };
};

const asksForNothing = (params: MessageSearchParams, indexOn: boolean): boolean => {
  if (params.rooms.length === 0) return true;
  if (params.kind === 'unencrypted') return !params.term;
  return !indexOn || (!params.term && Object.keys(narrowing(params)).length === 0);
};

/**
 * Gives the function that reads one page of a search, the first without a
 * cursor. It stays the same one for as long as the same is asked for.
 */
export const useMessageSearch = (params: MessageSearchParams) => {
  const command = useCommand();
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  const indexOn = useSearchIndexEnabled();
  const indexState = useSearchIndexStateRef();
  const asked = JSON.stringify(params);

  return useMemo(() => {
    const search = JSON.parse(asked) as MessageSearchParams;
    return async (cursor?: string, signal?: AbortSignal): Promise<FoundPage> => {
      if (asksForNothing(search, indexOn)) return { highlights: [], rooms: [] };
      const from = cursor || undefined;
      if (search.kind === 'encrypted') {
        return readIndexPage(command, search, () => indexState.current, from, signal);
      }
      const watch = watchChanges(replica, account, signIn);
      try {
        return await readHomeserverPage(command, search, account, watch, from, signal);
      } finally {
        watch.release();
      }
    };
  }, [asked, command, replica, account, signIn, indexOn, indexState]);
};
