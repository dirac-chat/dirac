import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from 'jotai';
import { MatrixClient, SyncState } from 'matrix-js-sdk';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useAccountDataCallback } from '../../hooks/useAccountDataCallback';
import { useSyncState } from '../../hooks/useSyncState';
import { getAccountData } from '../../utils/room';
import { AccountDataEvent, DiracHiddenMediaContent } from '../../../types/matrix/accountData';
import { HIDDEN_ROOM_MEDIA_PREFIX, HIDDEN_USER_MEDIA_PREFIX } from '../hiddenMedia';
import { useHiddenMediaAtom } from './hiddenMedia';
import { settingsAtom } from '../settings';
import { useSetting } from './settings';

type SyncedLists = {
  userIds: string[];
  roomIds: string[];
};

const sanitizeIds = (ids: unknown): string[] =>
  Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];

// undefined = the account data event does not exist yet (pre-sync account).
const readRemoteLists = (mx: MatrixClient): SyncedLists | undefined => {
  const event = getAccountData(mx, AccountDataEvent.DiracHiddenMedia);
  if (!event) return undefined;
  const content = event.getContent<DiracHiddenMediaContent>();
  return {
    userIds: sanitizeIds(content.user_ids),
    roomIds: sanitizeIds(content.room_ids),
  };
};

const subsetIds = (hidden: Set<string>, prefix: string): string[] =>
  Array.from(hidden)
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));

const localLists = (hidden: Set<string>): SyncedLists => ({
  userIds: subsetIds(hidden, HIDDEN_USER_MEDIA_PREFIX),
  roomIds: subsetIds(hidden, HIDDEN_ROOM_MEDIA_PREFIX),
});

const sameIds = (a: string[], b: string[]): boolean => {
  if (a.length !== b.length) return false;
  const bSet = new Set(b);
  return a.every((id) => bSet.has(id));
};

const sameLists = (a: SyncedLists, b: SyncedLists): boolean =>
  sameIds(a.userIds, b.userIds) && sameIds(a.roomIds, b.roomIds);

const listsEmpty = (lists: SyncedLists): boolean =>
  lists.userIds.length === 0 && lists.roomIds.length === 0;

const unionLists = (a: SyncedLists, b: SyncedLists): SyncedLists => ({
  userIds: Array.from(new Set([...a.userIds, ...b.userIds])),
  roomIds: Array.from(new Set([...a.roomIds, ...b.roomIds])),
});

/**
 * Keeps the synced hidden-media lists — the per-user media filter (`user:`
 * keys) and the per-room media auto-load switch (`room:` keys) — in sync
 * across devices through the `chat.dirac.hidden_media` account data event.
 * Mount exactly once, inside `HiddenMediaProvider`.
 *
 * Model: account data is the source of truth. Remote changes are adopted via
 * a single atomic SET_SYNCED write; local changes push both lists up. Both
 * sides no-op when already equal, which is also what breaks echo loops
 * (adopting a remote update leaves local equal to remote, so the push that
 * follows the local write is skipped; our own push echoes back an event whose
 * adoption is a no-op). If the event does not exist yet, the local lists seed
 * it, migrating pre-sync accounts. The `media:`/`url:` namespaces stay
 * device-local by design.
 *
 * The whole mechanism is gated by the per-device `syncHiddenMediaLists`
 * setting: with it off this device neither pushes nor adopts — its lists are
 * fully independent (e.g. filter someone only on mobile). Turning it back ON
 * mid-session union-merges local into remote instead of adopting remote as
 * truth: the local lists were deliberately curated while unsynced, so joining
 * sync must share them, not discard them.
 */
export function HiddenMediaSync() {
  const mx = useMatrixClient();
  const hiddenMediaAtom = useHiddenMediaAtom();
  const store = useStore();
  const [syncEnabled] = useSetting(settingsAtom, 'syncHiddenMediaLists');
  const prevEnabledRef = useRef<boolean | undefined>(undefined);

  // Account data read before the first LIVE sync can be stale: the client
  // becomes PREPARED straight from the IndexedDB cache, which only persists
  // periodically — so it can lag writes from the end of the previous session
  // (our own included). Destructively adopting that stale snapshot deletes
  // fresh local entries for a few seconds until /sync catches up, and any
  // media that auto-loaded in that window stayed visible. So the reconcile
  // waits until server truth is confirmed: the first non-cache PREPARED or
  // the first SYNCING state.
  const [serverTruthReady, setServerTruthReady] = useState(
    () => mx.getSyncState() === SyncState.Syncing
  );
  const localDirtyRef = useRef(false);
  useSyncState(
    mx,
    useCallback((state, _prevState, data) => {
      if (state === SyncState.Syncing || (state === SyncState.Prepared && !data?.fromCache)) {
        setServerTruthReady(true);
      }
    }, [])
  );

  const adoptRemote = useCallback(
    (lists: SyncedLists) => {
      store.set(hiddenMediaAtom, {
        type: 'SET_SYNCED',
        userIds: lists.userIds,
        roomIds: lists.roomIds,
      });
    },
    [store, hiddenMediaAtom]
  );

  const pushLocal = useCallback(() => {
    const local = localLists(store.get(hiddenMediaAtom));
    const remote = readRemoteLists(mx);
    if (remote !== undefined && sameLists(local, remote)) return;
    const content: DiracHiddenMediaContent = {
      user_ids: local.userIds,
      room_ids: local.roomIds,
    };
    mx.setAccountData(AccountDataEvent.DiracHiddenMedia as any, content as any).catch(() => {
      // Offline/transient failure: the lists stay locally applied; the next
      // local change (or next session start with no remote event) retries.
    });
  }, [store, hiddenMediaAtom, mx]);

  // Reconcile once server truth is confirmed, and whenever sync is
  // (re-)enabled after that. Startup: adopt remote when it exists, otherwise
  // seed it from the local lists. Re-enable mid-session (off → on):
  // union-merge instead, then push so local-only entries reach the other
  // devices (the push after adoptRemote(union) is needed for the local ⊇
  // remote case, where the union write is a local no-op and the subscription
  // below never fires). A local write that raced the pre-ready window was
  // already pushed — local wins there instead of being clobbered by remote.
  useEffect(() => {
    if (!serverTruthReady) return;
    const wasEnabled = prevEnabledRef.current;
    prevEnabledRef.current = syncEnabled;
    if (!syncEnabled) return;

    const remote = readRemoteLists(mx);
    const local = localLists(store.get(hiddenMediaAtom));
    if (remote === undefined) {
      if (!listsEmpty(local)) pushLocal();
      return;
    }
    if (wasEnabled === false) {
      adoptRemote(unionLists(remote, local));
      pushLocal();
    } else if (localDirtyRef.current) {
      localDirtyRef.current = false;
      pushLocal();
    } else {
      adoptRemote(remote);
    }
  }, [serverTruthReady, syncEnabled, mx, store, hiddenMediaAtom, adoptRemote, pushLocal]);

  // Remote updates (other devices) → adopt.
  useAccountDataCallback(
    mx,
    useCallback(
      (mEvent) => {
        if (!syncEnabled) return;
        if (mEvent.getType() !== AccountDataEvent.DiracHiddenMedia) return;
        const content = mEvent.getContent<DiracHiddenMediaContent>();
        adoptRemote({
          userIds: sanitizeIds(content.user_ids),
          roomIds: sanitizeIds(content.room_ids),
        });
      },
      [syncEnabled, adoptRemote]
    )
  );

  // Local updates (any HIDE/SHOW/TOGGLE on a user:/room: key) → push. A
  // write before server truth is confirmed also marks the lists dirty so the
  // at-ready reconcile pushes instead of adopting possibly-stale remote.
  useEffect(() => {
    if (!syncEnabled) return undefined;
    return store.sub(hiddenMediaAtom, () => {
      if (!serverTruthReady) localDirtyRef.current = true;
      pushLocal();
    });
  }, [syncEnabled, serverTruthReady, store, hiddenMediaAtom, pushLocal]);

  return null;
}
