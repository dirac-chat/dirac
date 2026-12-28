// One page of a message search: of the homeserver, which searches the rooms
// that are not encrypted, or of this device's index of those that are.
import { useMemo } from 'react';
import { RunCommand, useAccount, useCommand, useReplica, useSignIn } from '../../../backend/hooks';
import type {
  IndexState,
  ReactionCount,
  SearchFilter,
  SearchOrder,
} from '../../../backend/protocol.gen';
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

export type ResultItem = {
  rank: number;
  event: SearchEvent;
  context: SearchContext;
  /** What the index knows besides the message. */
  indexed?: { reactions: ReactionCount[]; editedBy?: string };
  /** From the homeserver: the edit whose text is shown. */
  editId?: string;
  /** From the homeserver: shows a latest edit that is not known by its ID. */
  edited?: boolean;
};

/** Results of one room that follow one another. */
export type ResultGroup = { roomId: string; items: ResultItem[] };

export type SearchResult = {
  /** Where the next page begins; absent on the last. */
  nextToken?: string;
  /** The words to mark in what was found. */
  highlights: string[];
  groups: ResultGroup[];
  /** Of the index: the history of a room searched was still being fetched. */
  filling?: boolean;
  /** Of the homeserver: per room, the change up to which its results were checked. */
  seen?: Record<string, number>;
  /** Of the homeserver: when the oldest message it gave was sent. */
  reached?: number;
  /** Of the homeserver: it stopped short, and more may match further back. */
  bounded?: boolean;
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

const grouped = (items: ResultItem[]): ResultGroup[] => {
  const groups: ResultGroup[] = [];
  items.forEach((item) => {
    const roomId = item.event.room_id;
    const last = groups[groups.length - 1];
    if (last?.roomId === roomId) last.items.push(item);
    else groups.push({ roomId, items: [item] });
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
): Promise<SearchResult> => {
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
    ({ event, reactions, editedBy }): ResultItem => ({
      rank: 0,
      event: event as unknown as SearchEvent,
      context: { events_before: [], events_after: [], profile_info: {} },
      indexed: { reactions, editedBy },
    })
  );
  const groups = await withStoredProfiles(command, grouped(items));
  signal?.throwIfAborted();
  return { nextToken: page.next, highlights: searchedWords(params.term), groups, filling };
};

const readHomeserverPage = async (
  command: RunCommand,
  params: MessageSearchParams,
  me: string,
  watch: ChangeWatch,
  cursor?: string,
  signal?: AbortSignal
): Promise<SearchResult> => {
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
    ({ rank, result, context, editId, edited }): ResultItem => ({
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
    nextToken: page.next_batch,
    highlights: page.highlights ?? [],
    groups,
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
    return async (cursor?: string, signal?: AbortSignal): Promise<SearchResult> => {
      if (asksForNothing(search, indexOn)) return { highlights: [], groups: [] };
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
