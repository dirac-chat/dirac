import { useCallback, useEffect } from 'react';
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
 */
export function HiddenMediaUserSync() {
  const mx = useMatrixClient();
  const hiddenMediaAtom = useHiddenMediaAtom();
  const store = useStore();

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

  // Startup reconcile: adopt remote when it exists, otherwise seed it from
  // the local list.
  useEffect(() => {
    const remote = readRemoteUserIds(mx);
    if (remote === undefined) {
      if (localUserIds(store.get(hiddenMediaAtom)).length > 0) pushLocal();
      return;
    }
    adoptRemote(remote);
  }, [mx, store, hiddenMediaAtom, adoptRemote, pushLocal]);

  // Remote updates (other devices) → adopt.
  useAccountDataCallback(
    mx,
    useCallback(
      (mEvent) => {
        if (mEvent.getType() !== AccountDataEvent.DiracHiddenMediaUsers) return;
        adoptRemote(sanitizeUserIds(mEvent.getContent<DiracHiddenMediaUsersContent>().user_ids));
      },
      [adoptRemote]
    )
  );

  // Local updates (any HIDE/SHOW/TOGGLE on a user: key) → push.
  useEffect(
    () => store.sub(hiddenMediaAtom, pushLocal),
    [store, hiddenMediaAtom, pushLocal]
  );

  return null;
}
