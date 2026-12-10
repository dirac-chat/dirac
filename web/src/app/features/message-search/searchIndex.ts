// The message search index lives in the backend (`search.*` commands and the
// `searchIndex` stream). This is the UI's side of it: the index's state, and
// the search page's filters as the backend takes them.
import { useCallback, useMemo, useRef, useState } from 'react';
import { useAccount, useStreamValue } from '../../../backend/hooks';
import { isTauriApp } from '../../utils/desktop';
import type {
  EmojiAlias,
  HasKind,
  IndexState,
  IndexUnavailable,
  IndexedRoom,
  MessageHit,
  ReactionPredicate,
  SearchHit,
  SearchFilter,
  SearchStamp,
} from '../../../backend/protocol.gen';
import { serverHostAvailable } from '../../../backend/serverHost';

export const ENCRYPTED_SEARCH_DISABLED_REASON =
  'Encrypted channel search is turned off. Enable encrypted channel indexing in Settings, then enable continuous backfetching in each room you want to search.';

export const ENCRYPTED_SEARCH_STORAGE_UNAVAILABLE_REASON =
  'Encrypted search is unavailable in this window because Dirac cannot access the private storage it needs to keep the search index. Try a regular browser window if you are browsing privately.';

/**
 * The index could not be started here (`failed`): what is stored was not
 * found wrong, and is kept. In a browser Dirac tries again by itself, and
 * a reload does; in the apps the index starts with the app. A reset would
 * delete an index that the next try opens, so nothing here suggests one.
 */
export const encryptedSearchFailedReason = (app: boolean): string =>
  `Encrypted search is unavailable in this window right now: Dirac could not start the search index. Your index is kept. ${
    app ? 'Restart' : 'Reload'
  } Dirac to try again.`;

/**
 * What is stored cannot be read (`unreadable`), at a second try too. Only
 * a reset makes the index again, and one that could not be read gives the
 * new index no rooms to fetch the history of.
 */
export const encryptedSearchUnreadableReason = (app: boolean): string =>
  `Dirac could not read the search index for encrypted rooms. ${
    app ? 'Restart' : 'Reload'
  } Dirac to try again. If this message stays, reset the index under Settings > Search; Dirac then starts a new index, and you choose again which rooms it fetches the history of.`;

export const ENCRYPTED_SEARCH_NEWER_REASON =
  'The search index on this device was made by a newer version of Dirac, which this one cannot read. Update Dirac, or delete the index and make it again under Settings, Search.';

/**
 * Why the index cannot be used, in words, for the states that last;
 * `app` in the desktop and Android apps. Nothing for an index that works,
 * or is only opening or busy.
 */
export const indexUnavailableReason = (
  unavailable: IndexUnavailable | undefined,
  app: boolean
): string | undefined => {
  switch (unavailable) {
    case 'noStorage':
      return ENCRYPTED_SEARCH_STORAGE_UNAVAILABLE_REASON;
    case 'failed':
      return encryptedSearchFailedReason(app);
    case 'unreadable':
      return encryptedSearchUnreadableReason(app);
    case 'newer':
      return ENCRYPTED_SEARCH_NEWER_REASON;
    default:
      return undefined;
  }
};

/** An event as a search returns it: the raw event with the room it is in. */
export type SearchEvent = {
  event_id: string;
  room_id: string;
  sender: string;
  origin_server_ts: number;
  type: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  content: Record<string, any>;
  unsigned?: {
    redacted_because?: { content?: { reason?: string } };
    [key: string]: unknown;
  };
};

export type ReactionKind = 'unicode' | 'custom';

/**
 * Reactions a result must have, as the search page keeps them in its
 * address: one of `reactions` (by anyone, or by `sender`), or any reaction
 * by `sender`. A canonical key is `u:` and the emoji, or `c:` and the
 * `mxc://` address of a custom one.
 */
export type ReactionSearchPredicate = {
  reactions?: Array<{
    canonicalKey: string;
    reactionKind?: ReactionKind;
    reactionUnicode?: string;
    reactionMxcUrl?: string;
    shortcode?: string;
  }>;
  sender?: string;
};

export type ReactionSearchFilter = {
  predicates: ReactionSearchPredicate[];
};

export type CustomEmojiAlias = {
  reactionMxcUrl: string;
  shortcode: string;
  usageCount: number;
  lastSeenTs: number;
};

/** The reaction key the backend uses for a canonical key. */
export const reactionKey = (canonicalKey: string): string =>
  canonicalKey.startsWith('u:') || canonicalKey.startsWith('c:')
    ? canonicalKey.slice(2)
    : canonicalKey;

/** The canonical key of a reaction key the backend gives. */
export const canonicalReactionKey = (key: string): string =>
  key.startsWith('mxc://') ? `c:${key}` : `u:${key}`;

export const reactionPredicates = (filter?: ReactionSearchFilter): ReactionPredicate[] =>
  (filter?.predicates ?? []).flatMap((predicate) => {
    const keys = (predicate.reactions ?? [])
      .map((reaction) => reaction.canonicalKey)
      .filter((key) => key.length > 0)
      .map(reactionKey);
    const sender = predicate.sender || undefined;
    if (keys.length === 0 && !sender) return [];
    return [{ ...(keys.length > 0 ? { keys } : {}), ...(sender ? { sender } : {}) }];
  });

const HAS_KINDS: readonly HasKind[] = [
  'image',
  'video',
  'audio',
  'file',
  'location',
  'sticker',
  'poll',
  'url',
];

export const hasKinds = (hasTypes?: string[]): HasKind[] =>
  (hasTypes ?? []).filter((kind): kind is HasKind => HAS_KINDS.includes(kind as HasKind));

export const customEmojiAlias = (alias: EmojiAlias): CustomEmojiAlias => ({
  reactionMxcUrl: alias.key,
  shortcode: alias.shortcode,
  usageCount: alias.uses,
  lastSeenTs: alias.latest,
});

/** The account's search index: `undefined` until the backend has said. */
export const useSearchIndexState = (): IndexState | undefined =>
  useStreamValue('searchIndex', {}, useAccount());

/**
 * What reads of the index are shown under (`SearchStamp`): it changes with
 * every new revision or session of the index's state, and is absent while
 * the index cannot be read. Results, counts, cards and menus are kept under
 * it, so that nothing read before what may be shown narrowed is shown
 * again.
 */
export const stampKey = (state: IndexState | undefined): string | undefined =>
  state && !state.unavailable ? `${state.stamp.session}:${state.stamp.revision}` : undefined;

/** Whether a reply read under `stamp` may be shown under `state`. */
export const stampHolds = (stamp: SearchStamp, state: IndexState | undefined): boolean =>
  state !== undefined &&
  stamp.session === state.stamp.session &&
  stamp.revision >= state.stamp.revision;

/**
 * The index's own copy of a result it found (`search.message`), as far as
 * it may be shown now: `undefined` when the reply was read under what no
 * longer holds, `null` when the index has it no longer.
 */
export const heldHit = (
  reply: MessageHit,
  state: IndexState | undefined
): SearchHit | null | undefined => (stampHolds(reply.stamp, state) ? reply.hit ?? null : undefined);

/** A search result picked for its debug copy. */
export type DebugSelection = {
  roomId: string;
  roomName: string;
  event: SearchEvent;
  item: { rank: number; context: unknown; indexed?: unknown };
  mainEventId: string;
  openThreadRootId?: string;
};

/**
 * The text a search result's debug copy puts on the clipboard. A result of
 * the device's index is copied as the index has it now (`indexed`, checked
 * with `heldHit`): a message deleted, or a room withheld, since leaves only
 * its IDs, and one edited since (or whose edit was deleted) is copied as it
 * reads now. What the result showed goes with it only while that is still
 * what it says.
 */
export const debugCopy = (
  selection: DebugSelection,
  indexed: SearchHit | null | undefined,
  highlights: string[],
  searchTerm: string | undefined,
  debugFilter?: SearchFilter
): string => {
  const { event, item, mainEventId, openThreadRootId, roomId, roomName } = selection;
  const content: unknown = item.indexed
    ? (indexed?.event as { content?: unknown } | undefined)?.content ?? null
    : event.content;
  const shown =
    !item.indexed || (!!indexed && JSON.stringify(content) === JSON.stringify(event.content));
  return JSON.stringify(
    {
      roomId,
      roomName,
      eventId: event.event_id,
      mainEventId,
      openThreadRootId: openThreadRootId ?? null,
      highlights: shown ? highlights : null,
      result: {
        rank: item.rank,
        context: shown ? item.context : null,
      },
      event: {
        event_id: event.event_id,
        room_id: event.room_id,
        sender: event.sender,
        origin_server_ts: event.origin_server_ts,
        type: event.type,
        content,
      },
      searchTerm: searchTerm ?? null,
      indexFilter: item.indexed ? debugFilter ?? null : null,
      indexMatch: indexed?.debug ?? null,
      indexed: indexed
        ? { event: indexed.event, editedBy: indexed.editedBy, reactions: indexed.reactions }
        : null,
    },
    null,
    2
  );
};

/** A reply of the index read under a stamp that no longer holds. */
export class StaleSearchReply extends Error {
  constructor() {
    super('The search index changed while it was read.');
    this.name = 'StaleSearchReply';
  }
}

/** The index's latest state, for checking replies as they come. */
export const useSearchIndexStateRef = () => {
  const state = useSearchIndexState();
  const ref = useRef(state);
  ref.current = state;
  return ref;
};

/**
 * State read from the index and shown under the stamp it was read under:
 * once the index's state moves past that stamp, `empty` is shown instead,
 * until the next read. The setter takes the reply's stamp, and drops a
 * reply whose stamp no longer holds; without one (an empty or failed read)
 * the value is kept under the current stamp. The third value is the current
 * stamp's key, for effects to read again when it changes.
 */
export const useStampedState = <T>(empty: T) => {
  const stateRef = useSearchIndexStateRef();
  const key = stampKey(stateRef.current);
  const emptyRef = useRef(empty);
  const [kept, setKept] = useState<{ key?: string; value: T }>({ value: empty });
  const set = useCallback(
    (value: T, stamp?: SearchStamp) => {
      const state = stateRef.current;
      if (stamp && !stampHolds(stamp, state)) return;
      setKept({
        key: stamp ? `${stamp.session}:${stamp.revision}` : stampKey(state),
        value,
      });
    },
    [stateRef]
  );
  const shown = kept.key !== undefined && kept.key === key ? kept.value : emptyRef.current;
  return [shown, set, key] as const;
};

/** Whether messages are indexed on this device; yes until the backend says. */
export const useSearchIndexEnabled = (): boolean => useSearchIndexState()?.enabled ?? true;

/** The room's entry in the latest list, once the backend has read a list. */
export const useRoomIndexStatus = (
  roomId: string
): { status: IndexedRoom | undefined; roomsKnown: boolean } => {
  const state = useSearchIndexState();
  const status = useMemo(
    () => state?.rooms.find((room) => room.roomId === roomId),
    [state, roomId]
  );
  return { status, roomsKnown: state?.roomsKnown === true };
};

export type EncryptedSearchAvailability = {
  loading: boolean;
  encryptedSearchEnabled: boolean;
  persistentStorageAvailable: boolean;
  canUseEncryptedSearch: boolean;
  unavailableReason?: string;
};

export function useEncryptedSearchAvailability(): EncryptedSearchAvailability {
  const state = useSearchIndexState();
  const unavailable = state?.unavailable;
  const pending = unavailable === 'opening' || unavailable === 'busy';
  // Keep the search surface available after the first successful read.
  // Search replies are still checked against the live stream's stamp.
  const loading = state === undefined || (pending && !state.roomsKnown);
  const encryptedSearchEnabled = state?.enabled ?? true;
  const persistentStorageAvailable = !loading && (unavailable === undefined || pending);
  const unavailableReason = encryptedSearchEnabled
    ? indexUnavailableReason(unavailable, isTauriApp() || serverHostAvailable())
    : undefined;
  return {
    loading,
    encryptedSearchEnabled,
    persistentStorageAvailable,
    canUseEncryptedSearch: encryptedSearchEnabled && persistentStorageAvailable,
    unavailableReason,
  };
}
