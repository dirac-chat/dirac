// The message search index lives in the backend (`search.*` commands and the
// `searchIndex` stream). This is the UI's side of it: the index's state, and
// the search page's filters as the backend takes them.
import { useMemo } from 'react';
import { useAccount, useStreamValue } from '../../../backend/hooks';
import type {
  EmojiAlias,
  HasKind,
  IndexState,
  IndexedRoom,
  ReactionPredicate,
} from '../../../backend/protocol.gen';

export const ENCRYPTED_SEARCH_DISABLED_REASON =
  'Encrypted channel search is turned off. Enable encrypted channel indexing in Settings, then enable continuous backfetching in each room you want to search.';

export const ENCRYPTED_SEARCH_STORAGE_UNAVAILABLE_REASON =
  'Persistent local storage is unavailable in this runtime, so encrypted search cannot work here. In a browser, close other Dirac tabs and reload, or leave private browsing.';

export const ENCRYPTED_SEARCH_FAILED_REASON =
  'The search index on this device cannot be read: it may be damaged. Delete it and make it again under Settings, Search.';

export const ENCRYPTED_SEARCH_NEWER_REASON =
  'The search index on this device was made by a newer version of Dirac, which this one cannot read. Update Dirac, or delete the index and make it again under Settings, Search.';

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

/** Whether messages are indexed on this device; yes until the backend says. */
export const useSearchIndexEnabled = (): boolean => useSearchIndexState()?.enabled ?? true;

/** What the index knows of one room; `undefined` for a room it does not list. */
export const useRoomIndexStatus = (
  roomId: string
): { status: IndexedRoom | undefined; loading: boolean } => {
  const state = useSearchIndexState();
  const status = useMemo(
    () => state?.rooms.find((room) => room.roomId === roomId),
    [state, roomId]
  );
  return { status, loading: state === undefined };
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
  const loading = state === undefined || state.unavailable === 'opening';
  const encryptedSearchEnabled = state?.enabled ?? true;
  const persistentStorageAvailable = !loading && state?.unavailable === undefined;
  let unavailableReason: string | undefined;
  if (encryptedSearchEnabled && state?.unavailable === 'noStorage') {
    unavailableReason = ENCRYPTED_SEARCH_STORAGE_UNAVAILABLE_REASON;
  } else if (encryptedSearchEnabled && state?.unavailable === 'failed') {
    unavailableReason = ENCRYPTED_SEARCH_FAILED_REASON;
  } else if (encryptedSearchEnabled && state?.unavailable === 'newer') {
    unavailableReason = ENCRYPTED_SEARCH_NEWER_REASON;
  }
  return {
    loading,
    encryptedSearchEnabled,
    persistentStorageAvailable,
    canUseEncryptedSearch: encryptedSearchEnabled && persistentStorageAvailable,
    unavailableReason,
  };
}
