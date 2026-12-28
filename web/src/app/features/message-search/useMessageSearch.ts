import { useCallback } from 'react';
import { useAccount, useCommand, useReplica, useSignIn } from '../../../backend/hooks';
import type { ValueStore } from '../../../backend/replica';
import type {
  EventChanges,
  IndexState,
  ReactionCount,
  SearchFilter,
  SearchHit,
  SearchOrder,
} from '../../../backend/protocol.gen';
import {
  SearchEvent,
  ReactionSearchFilter,
  hasKinds,
  reactionPredicates,
  useSearchIndexEnabled,
  StaleSearchReply,
  stampHolds,
  useSearchIndexStateRef,
} from './searchIndex';
import { withStoredProfiles } from './searchProfiles';
import { readPublicSearchPage, recheckPublicHits } from './publicSearch';
import type { ChangeWatch, ServerHit, ServerSearchPage } from './publicSearch';
import { changesSince, resultChanged } from './usePublicSearchChanges';

/** The orders a search can be asked for. */
export const SearchOrderBy = { Recent: 'recent', Rank: 'rank' } as const;

export type SearchProfile = { displayname?: string; avatar_url?: string };
export type SearchContext = {
  events_before: SearchEvent[];
  events_after: SearchEvent[];
  /** The senders of the result and its context, as the homeserver knows them. */
  profile_info: Record<string, SearchProfile>;
};

export type ResultItem = {
  rank: number;
  event: SearchEvent;
  context: SearchContext;
  /** From the device's own index: the reactions it counted, and the latest edit. */
  indexed?: { reactions: ReactionCount[]; editedBy?: string };
  /** From the homeserver's search: the edit whose text the result shows. */
  editId?: string;
  /** Shows the text of a latest edit that is not known by its ID. */
  edited?: boolean;
};

export type ResultGroup = {
  roomId: string;
  items: ResultItem[];
};

export type SearchResult = {
  nextToken?: string;
  highlights: string[];
  groups: ResultGroup[];
  /**
   * From the device's index: whether Dirac was still fetching the history of
   * a room searched when the page was read, so that more can come.
   */
  filling?: boolean;
  /**
   * From the homeserver's search: per room, the change of its events up to
   * which the page's results were checked (`eventChanges`).
   */
  seen?: Record<string, number>;
  /** From the homeserver's search: the time of the oldest message it gave for the page. */
  reached?: number;
  /** From the homeserver's search: the page stopped short, and more may match further back. */
  bounded?: boolean;
};

const groupSearchResult = (results: ServerHit[]): ResultGroup[] => {
  const groups: ResultGroup[] = [];

  results.forEach((item) => {
    const roomId = item.result.room_id;
    const resultItem: ResultItem = {
      rank: item.rank,
      event: item.result,
      context: {
        events_before: item.context?.events_before ?? [],
        events_after: item.context?.events_after ?? [],
        profile_info: item.context?.profile_info ?? {},
      },
      ...(item.editId ? { editId: item.editId } : {}),
      ...(item.edited ? { edited: true } : {}),
    };

    const lastAddedGroup: ResultGroup | undefined = groups[groups.length - 1];
    if (lastAddedGroup && roomId === lastAddedGroup.roomId) {
      lastAddedGroup.items.push(resultItem);
      return;
    }
    groups.push({
      roomId,
      items: [resultItem],
    });
  });

  return groups;
};

const parseSearchResult = (roomEvents: ServerSearchPage): SearchResult => {
  const searchResult: SearchResult = {
    nextToken: roomEvents?.next_batch,
    highlights: roomEvents?.highlights ?? [],
    groups: groupSearchResult(roomEvents?.results ?? []),
    ...(roomEvents.reached !== undefined ? { reached: roomEvents.reached } : {}),
    ...(roomEvents.bounded ? { bounded: true } : {}),
  };

  return searchResult;
};

function hitToResultItem(hit: SearchHit): ResultItem {
  return {
    rank: 0,
    event: hit.event as unknown as SearchEvent,
    indexed: { reactions: hit.reactions, editedBy: hit.editedBy },
    context: {
      events_before: [],
      events_after: [],
      profile_info: {},
    },
  };
}

function groupLocalResults(hits: SearchHit[]): ResultGroup[] {
  const groups: ResultGroup[] = [];

  hits.forEach((hit) => {
    const item = hitToResultItem(hit);
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && lastGroup.roomId === item.event.room_id) {
      lastGroup.items.push(item);
    } else {
      groups.push({ roomId: item.event.room_id, items: [item] });
    }
  });

  return groups;
}

export type MessageSearchParams = {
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

export const SearchOrderOldest = 'oldest';

/** The search page's filters as the backend's index takes them. */
export const indexFilter = (params: MessageSearchParams): SearchFilter => ({
  rooms: params.rooms,
  terms: params.term ?? '',
  ...(params.senders?.length ? { senders: params.senders } : {}),
  ...(params.ignoredSenders?.length ? { excludedSenders: params.ignoredSenders } : {}),
  ...(params.mentionedUser ? { mentionsMe: true } : {}),
  ...(params.mentionedRoom ? { mentionsRoom: true } : {}),
  ...(params.mentionedUserIds?.length ? { mentioned: params.mentionedUserIds } : {}),
  ...(params.domains?.length ? { domains: params.domains } : {}),
  ...(params.hasTypes?.length ? { has: hasKinds(params.hasTypes) } : {}),
  ...(params.reactions?.predicates.length
    ? { reactions: reactionPredicates(params.reactions) }
    : {}),
  ...(typeof params.afterTs === 'number' ? { after: params.afterTs } : {}),
  ...(typeof params.beforeTs === 'number' ? { before: params.beforeTs } : {}),
});

/** The words the index looked for, without quotation marks, which it does not take for text. */
const searchedWords = (term = ''): string[] =>
  term
    .split(/\s+/)
    .map((word) => word.replace(/^["“”„«»]+|["“”„«»]+$/gu, ''))
    .filter((word) => word.length > 0);

const indexOrder = (order?: string): SearchOrder => {
  if (order === SearchOrderBy.Rank) return 'rank';
  if (order === SearchOrderOldest) return 'oldest';
  return 'newest';
};

/**
 * Whether Dirac is still fetching the history of one of `rooms` for the
 * index, or is to try again: until it is done, a search of them can find
 * more than it does now.
 */
export const historyFilling = (state: IndexState | undefined, rooms: string[]): boolean => {
  if (!state) return false;
  const searched = new Set(rooms);
  return state.rooms.some(
    (room) =>
      searched.has(room.roomId) && (room.history === 'fetching' || room.history === 'retrying')
  );
};

/**
 * The count of results as the search shows it: the rows loaded, followed by
 * "+" while more can still load (`more`), so that it never goes down as
 * pages load and is exact once the end is reached.
 */
export const resultCountText = (rows: number, more: boolean): string =>
  more ? `${rows}+ results` : `${rows} result${rows === 1 ? '' : 's'}`;

/** How long a room's changes stay followed after a search read it. */
const WATCH_LINGER_MS = 30_000;
/**
 * How long a search waits for a room's changes to start being followed. A
 * stream it opened counts from nothing, so a change after it started is
 * seen either way; the wait only narrows the moment before it started.
 */
const WATCH_OPEN_MS = 1_500;

/**
 * Follows the changes of the rooms a search reads (`eventChanges`), from
 * before it checks their hits until well after it showed them, for the
 * results to take in a change that came meanwhile.
 */
const useChangeWatch = () => {
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  return useCallback((): ChangeWatch => {
    const held = new Map<string, ValueStore<EventChanges>>();
    return {
      open: async (roomIds) => {
        await Promise.all(
          roomIds
            .filter((roomId) => !held.has(roomId))
            .map((roomId) => {
              const store = replica.store(
                'eventChanges',
                { roomId },
                account,
                signIn
              ) as unknown as ValueStore<EventChanges>;
              held.set(roomId, store);
              replica.retain(store);
              if (store.get() !== undefined) return undefined;
              return new Promise<void>((resolve) => {
                let stop = () => {};
                const timer = setTimeout(() => {
                  stop();
                  resolve();
                }, WATCH_OPEN_MS);
                stop = store.subscribe(() => {
                  if (store.get() === undefined) return;
                  clearTimeout(timer);
                  stop();
                  resolve();
                });
              });
            })
        );
      },
      seq: (roomId) => held.get(roomId)?.get()?.seq ?? 0,
      since: (roomId, seq) => changesSince(held.get(roomId)?.get(), seq),
      release: () => held.forEach((store) => replica.release(store, WATCH_LINGER_MS)),
    };
  }, [replica, account, signIn]);
};

export const useMessageSearch = (params: MessageSearchParams) => {
  const command = useCommand();
  const me = useAccount();
  const changeWatch = useChangeWatch();
  const indexState = useSearchIndexStateRef();
  const {
    kind,
    term,
    order,
    rooms,
    senders,
    ignoredSenders,
    mentionedUserIds,
    domains,
    reactions,
    mentionedUser,
    mentionedRoom,
    hasTypes,
    afterTs,
    beforeTs,
  } = params;
  const encryptedSearchIndex = useSearchIndexEnabled();
  const hasEncryptedFilters =
    !!mentionedUser ||
    !!mentionedRoom ||
    !!(senders && senders.length > 0) ||
    !!(mentionedUserIds && mentionedUserIds.length > 0) ||
    !!(domains && domains.length > 0) ||
    !!(reactions && reactions.predicates.length > 0) ||
    !!(hasTypes && hasTypes.length > 0) ||
    typeof afterTs === 'number' ||
    typeof beforeTs === 'number';

  const searchMessages = useCallback(
    async (nextBatch?: string, signal?: AbortSignal) => {
      if (
        rooms.length === 0 ||
        (kind === 'unencrypted' && !term) ||
        (kind === 'encrypted' && !term && !hasEncryptedFilters)
      )
        return {
          highlights: [],
          groups: [],
        };
      const limit = 20;

      if (kind === 'unencrypted') {
        const watch = changeWatch();
        try {
          const page = await readPublicSearchPage(
            command,
            {
              rooms,
              senders,
              ignoredSenders,
              term,
              order,
              me,
              filters: {
                senders,
                mentionedUserIds,
                domains,
                reactions,
                mentionedUser,
                mentionedRoom,
                hasTypes,
                afterTs,
                beforeTs,
              },
            },
            nextBatch,
            signal,
            watch
          );
          const result = parseSearchResult(page);
          result.groups = await withStoredProfiles(command, result.groups);
          signal?.throwIfAborted();
          // What changed while the page was read and named is read again.
          const seen: Record<string, number> = {};
          const checked = page.since ?? {};
          result.groups.forEach(({ roomId }) => {
            seen[roomId] = watch.seq(roomId);
          });
          result.groups = await recheckPublicHits(
            command,
            result.groups,
            (item, roomId) => resultChanged(item, watch.since(roomId, checked[roomId] ?? 0), true),
            term ?? ''
          );
          signal?.throwIfAborted();
          result.seen = seen;
          return result;
        } finally {
          watch.release();
        }
      }

      if (!encryptedSearchIndex) {
        return {
          highlights: [],
          groups: [],
        };
      }

      // Read before the page: a room that finished meanwhile is fetched
      // again once the state says so.
      const filling = historyFilling(indexState.current, rooms);
      const page = await command('search.messages', {
        ...indexFilter({
          kind,
          term,
          rooms,
          senders,
          ignoredSenders,
          mentionedUserIds,
          domains,
          reactions,
          mentionedUser,
          mentionedRoom,
          hasTypes,
          afterTs,
          beforeTs,
        }),
        order: indexOrder(order),
        limit,
        cursor: nextBatch,
      });
      signal?.throwIfAborted();
      // Read in another session of the index: what it may show is not known.
      if (!stampHolds(page.stamp, indexState.current)) throw new StaleSearchReply();
      const highlights = searchedWords(term);
      const groups = await withStoredProfiles(command, groupLocalResults(page.results));
      signal?.throwIfAborted();
      return {
        nextToken: page.next,
        highlights,
        groups,
        filling,
      };
    },
    [
      kind,
      command,
      me,
      changeWatch,
      indexState,
      term,
      order,
      rooms,
      senders,
      ignoredSenders,
      mentionedUserIds,
      domains,
      reactions,
      mentionedUser,
      mentionedRoom,
      hasTypes,
      afterTs,
      beforeTs,
      hasEncryptedFilters,
      encryptedSearchIndex,
    ]
  );

  return searchMessages;
};
