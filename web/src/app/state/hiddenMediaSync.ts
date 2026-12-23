import { createStore } from 'jotai';
import { AccountDataEvent, DiracHiddenMediaContent } from '../../types/matrix/accountData';
import {
  HIDDEN_ROOM_MEDIA_PREFIX,
  HIDDEN_USER_MEDIA_PREFIX,
  HiddenMediaAtom,
  hasStoredHiddenMedia,
} from './hiddenMedia';
import { AccountDataMirrorConfig, AccountDataSource } from './accountDataMirror';
import { changedInOtherTab } from './utils/atomWithLocalStorage';

/** Feature key: names the joined marker and the join prompt's entry. */
export const HIDDEN_MEDIA_SYNC_FEATURE = 'hiddenMedia';

export type SyncedLists = {
  userIds: string[];
  roomIds: string[];
};

export const EMPTY_SYNCED_LISTS: SyncedLists = { userIds: [], roomIds: [] };

const sanitizeIds = (ids: unknown): string[] =>
  Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];

// undefined = the account data event does not exist yet (pre-sync account).
export const readRemoteLists = (source: AccountDataSource): SyncedLists | undefined => {
  const content = source.get(AccountDataEvent.DiracHiddenMedia) as
    | Partial<DiracHiddenMediaContent>
    | undefined;
  if (content === undefined) return undefined;
  return {
    userIds: sanitizeIds(content?.user_ids),
    roomIds: sanitizeIds(content?.room_ids),
  };
};

export const pushRemoteLists = async (
  source: AccountDataSource,
  local: SyncedLists
): Promise<void> => {
  const content: DiracHiddenMediaContent = {
    user_ids: local.userIds,
    room_ids: local.roomIds,
  };
  await source.set(AccountDataEvent.DiracHiddenMedia, content);
};

const subsetIds = (hidden: Set<string>, prefix: string): string[] =>
  Array.from(hidden)
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));

export const localLists = (hidden: Set<string>): SyncedLists => ({
  userIds: subsetIds(hidden, HIDDEN_USER_MEDIA_PREFIX),
  roomIds: subsetIds(hidden, HIDDEN_ROOM_MEDIA_PREFIX),
});

const sameIds = (a: string[], b: string[]): boolean => {
  if (a.length !== b.length) return false;
  const bSet = new Set(b);
  return a.every((id) => bSet.has(id));
};

export const sameLists = (a: SyncedLists, b: SyncedLists): boolean =>
  sameIds(a.userIds, b.userIds) && sameIds(a.roomIds, b.roomIds);

/** `remote` with the entries added since `base`, and without those removed since. */
const mergeIds = (base: string[], local: string[], remote: string[]): string[] => {
  const [had, has, theirs] = [base, local, remote].map((ids) => new Set(ids));
  return remote
    .filter((id) => has.has(id) || !had.has(id))
    .concat(local.filter((id) => !had.has(id) && !theirs.has(id)));
};

export const mergeLists = (
  base: SyncedLists,
  local: SyncedLists,
  remote: SyncedLists
): SyncedLists => ({
  userIds: mergeIds(base.userIds, local.userIds, remote.userIds),
  roomIds: mergeIds(base.roomIds, local.roomIds, remote.roomIds),
});

const restoreLists = (stored: unknown): SyncedLists => {
  const { userIds, roomIds } = (stored ?? {}) as Partial<Record<keyof SyncedLists, unknown>>;
  return { userIds: sanitizeIds(userIds), roomIds: sanitizeIds(roomIds) };
};

export const listsEmpty = (lists: SyncedLists): boolean =>
  lists.userIds.length === 0 && lists.roomIds.length === 0;

export const countLists = (lists: SyncedLists): number =>
  lists.userIds.length + lists.roomIds.length;

type JotaiStore = ReturnType<typeof createStore>;

type HiddenMediaMirrorConfigProps = {
  userId: string;
  store: JotaiStore;
  hiddenMediaAtom: HiddenMediaAtom;
  setSyncEnabled: (enabled: boolean) => void;
};

/**
 * The hidden-media half of the account data mirror: the per-user media filter
 * (`user:` keys) and the per-room media auto-load switch (`room:` keys),
 * carried in the `chat.dirac.hidden_media` account data event. The `media:` and
 * `url:` namespaces stay device-local by design and the atom's `SET_SYNCED`
 * action leaves them alone.
 *
 * React-free so the mirror's decision table can be driven against a fake
 * source in tests; `state/hooks/hiddenMediaSync.tsx` wires it up.
 */
export const makeHiddenMediaMirrorConfig = ({
  userId,
  store,
  hiddenMediaAtom,
  setSyncEnabled,
}: HiddenMediaMirrorConfigProps): AccountDataMirrorConfig<SyncedLists> => ({
  feature: HIDDEN_MEDIA_SYNC_FEATURE,
  userId,
  remoteEventTypes: [AccountDataEvent.DiracHiddenMedia],
  empty: EMPTY_SYNCED_LISTS,
  local: {
    read: () => localLists(store.get(hiddenMediaAtom)),
    write: (lists) =>
      store.set(hiddenMediaAtom, {
        type: 'SET_SYNCED',
        userIds: lists.userIds,
        roomIds: lists.roomIds,
      }),
    subscribe: (listener) =>
      store.sub(hiddenMediaAtom, () =>
        listener(changedInOtherTab() && !hasStoredHiddenMedia(userId))
      ),
  },
  readRemote: readRemoteLists,
  pushRemote: pushRemoteLists,
  merge: mergeLists,
  restore: restoreLists,
  equals: sameLists,
  isEmpty: listsEmpty,
  count: countLists,
  setSyncEnabled,
});
