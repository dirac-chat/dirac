import { useCallback, useEffect, useRef } from 'react';
import { useStore } from 'jotai';
import { MatrixClient } from 'matrix-js-sdk';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useAccountDataCallback } from '../../hooks/useAccountDataCallback';
import { getAccountData } from '../../utils/room';
import {
  AccountDataEvent,
  DiracHiddenMediaUsersContent,
} from '../../../types/matrix/accountData';
import { HIDDEN_USER_MEDIA_PREFIX } from '../hiddenMedia';
import { useHiddenMediaAtom } from './hiddenMedia';
import { settingsAtom } from '../settings';
import { useSetting } from './settings';

const sanitizeUserIds = (userIds: unknown): string[] =>
  Array.isArray(userIds) ? userIds.filter((uId): uId is string => typeof uId === 'string') : [];

// undefined = the account data event does not exist yet (pre-sync account).
const readRemoteUserIds = (mx: MatrixClient): string[] | undefined => {
  const event = getAccountData(mx, AccountDataEvent.DiracHiddenMediaUsers);
  if (!event) return undefined;
  return sanitizeUserIds(event.getContent<DiracHiddenMediaUsersContent>().user_ids);
};

const localUserIds = (hidden: Set<string>): string[] =>
  Array.from(hidden)
    .filter((key) => key.startsWith(HIDDEN_USER_MEDIA_PREFIX))
    .map((key) => key.slice(HIDDEN_USER_MEDIA_PREFIX.length));

const sameUserIds = (a: string[], b: string[]): boolean => {
  if (a.length !== b.length) return false;
  const bSet = new Set(b);
  return a.every((uId) => bSet.has(uId));
};

/**
 * Keeps the per-user media filter (`user:` keys of the hidden-media set) in
 * sync across devices through the `chat.dirac.hidden_media_users` account data
 * event. Mount exactly once, inside `HiddenMediaProvider`.
 *
 * Model: account data is the source of truth. Remote changes are adopted via
 * a single atomic SET_USERS write; local changes push the full list up. Both
 * sides no-op when already equal, which is also what breaks echo loops
 * (adopting a remote update leaves local equal to remote, so the push that
 * follows the local write is skipped; our own push echoes back an event whose
 * adoption is a no-op). If the event does not exist yet, the local list seeds
 * it, migrating pre-sync accounts. The `media:`/`url:` namespaces stay
 * device-local by design.
 *
 * The whole mechanism is gated by the per-device `syncHiddenMediaUsers`
 * setting: with it off this device neither pushes nor adopts — its list is
 * fully independent (e.g. filter someone only on mobile). Turning it back ON
 * mid-session union-merges local into remote instead of adopting remote as
 * truth: the local list was deliberately curated while unsynced, so joining
 * sync must share it, not discard it.
 */
export function HiddenMediaUserSync() {
  const mx = useMatrixClient();
  const hiddenMediaAtom = useHiddenMediaAtom();
  const store = useStore();
  const [syncEnabled] = useSetting(settingsAtom, 'syncHiddenMediaUsers');
  const prevEnabledRef = useRef<boolean | undefined>(undefined);

  const adoptRemote = useCallback(
    (userIds: string[]) => {
      store.set(hiddenMediaAtom, { type: 'SET_USERS', userIds });
    },
    [store, hiddenMediaAtom]
  );

  const pushLocal = useCallback(() => {
    const local = localUserIds(store.get(hiddenMediaAtom));
    const remote = readRemoteUserIds(mx);
    if (remote !== undefined && sameUserIds(local, remote)) return;
    const content: DiracHiddenMediaUsersContent = { user_ids: local };
    mx.setAccountData(AccountDataEvent.DiracHiddenMediaUsers as any, content as any).catch(() => {
      // Offline/transient failure: the list stays locally applied; the next
      // local change (or next session start with no remote event) retries.
    });
  }, [store, hiddenMediaAtom, mx]);

  // Reconcile on startup and whenever sync is (re-)enabled. Startup: adopt
  // remote when it exists, otherwise seed it from the local list. Re-enable
  // mid-session (off → on): union-merge instead, then push so local-only
  // entries reach the other devices (the push after adoptRemote(union) is
  // needed for the local ⊇ remote case, where the union write is a local
  // no-op and the subscription below never fires).
  useEffect(() => {
    const wasEnabled = prevEnabledRef.current;
    prevEnabledRef.current = syncEnabled;
    if (!syncEnabled) return;

    const remote = readRemoteUserIds(mx);
    const local = localUserIds(store.get(hiddenMediaAtom));
    if (remote === undefined) {
      if (local.length > 0) pushLocal();
      return;
    }
    if (wasEnabled === false) {
      adoptRemote(Array.from(new Set([...remote, ...local])));
      pushLocal();
    } else {
      adoptRemote(remote);
    }
  }, [syncEnabled, mx, store, hiddenMediaAtom, adoptRemote, pushLocal]);

  // Remote updates (other devices) → adopt.
  useAccountDataCallback(
    mx,
    useCallback(
      (mEvent) => {
        if (!syncEnabled) return;
        if (mEvent.getType() !== AccountDataEvent.DiracHiddenMediaUsers) return;
        adoptRemote(sanitizeUserIds(mEvent.getContent<DiracHiddenMediaUsersContent>().user_ids));
      },
      [syncEnabled, adoptRemote]
    )
  );

  // Local updates (any HIDE/SHOW/TOGGLE on a user: key) → push.
  useEffect(() => {
    if (!syncEnabled) return undefined;
    return store.sub(hiddenMediaAtom, pushLocal);
  }, [syncEnabled, store, hiddenMediaAtom, pushLocal]);

  return null;
}
