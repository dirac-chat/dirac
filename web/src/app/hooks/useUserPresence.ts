import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useAccount, useReplica } from '../../backend/hooks';
import { KeyedStore, StoreFor, stableKey } from '../../backend/replica';
import { StreamName } from '../../backend/client';
import {
  PresenceState,
  Streams,
  UserPresence as BackendPresence,
} from '../../backend/protocol.gen';
import { usePageVisible } from './usePageVisible';

export enum Presence {
  Online = 'online',
  Unavailable = 'unavailable',
  Offline = 'offline',
}

export type UserPresence = {
  presence: Presence;
  status?: string;
  active: boolean;
  lastActiveTs?: number;
};

/** A user nobody has heard from is shown as offline. */
export const presenceOf = (state: PresenceState | undefined): Presence => {
  if (state === 'online') return Presence.Online;
  if (state === 'unavailable') return Presence.Unavailable;
  return Presence.Offline;
};

/**
 * What an answer about a user shows now: nothing for one the homeserver
 * gave none, and nothing for one that could not be asked again lately
 * (`stale`: the check failed, or the homeserver stopped answering), which
 * is no longer current.
 */
export const currentPresence = (
  item: Pick<BackendPresence, 'presence' | 'stale'> | undefined
): Presence | undefined =>
  item && item.presence !== 'unknown' && !item.stale ? presenceOf(item.presence) : undefined;

// A presence stream makes the backend talk to the homeserver for as long as
// it is open, so it closes as soon as nothing needs it, instead of lingering
// like other streams do.
const PRESENCE_LINGER = 100;

const NONE: readonly BackendPresence[] = [];
const noSubscribe = () => () => {};
const noItems = () => NONE;

/**
 * Keeps a presence stream open while `params` is given, and closes it soon
 * after they are not. The backend talks to the homeserver about presence
 * only while such a stream is open, so callers pass `undefined` whenever
 * nothing on screen needs it.
 */
export const usePresenceStream = <S extends Extract<StreamName, 'presence' | 'ownPresence'>>(
  stream: S,
  params: Streams[S]['params'] | undefined
): StoreFor<S> | undefined => {
  const replica = useReplica();
  const account = useAccount();
  const paramsKey = params && stableKey(params);
  const store = useMemo(
    () => (params ? replica.store(stream, params, account) : undefined),
    // The parameters are compared by content: callers build them inline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [replica, stream, paramsKey, account]
  );
  useEffect(() => {
    if (!store) return undefined;
    replica.retain(store);
    // A page being hidden closes its streams at once: a WebView in the
    // background may run no timer until it is shown again.
    return () =>
      replica.release(store, document.visibilityState === 'hidden' ? 0 : PRESENCE_LINGER);
  }, [replica, store]);
  return store;
};

const usePresenceStore = (params: Streams['presence']['params'] | undefined) =>
  usePresenceStream('presence', params) as unknown as KeyedStore<BackendPresence> | undefined;

/**
 * A user's presence while it is on screen, as a profile shows it. Nothing is
 * asked while the page is hidden.
 */
export const useUserPresence = (userId: string): UserPresence | undefined => {
  const visible = usePageVisible();
  const store = usePresenceStore(visible ? { users: [userId] } : undefined);
  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribeKey(userId, listener) : () => {}),
    [store, userId]
  );
  const get = useCallback(() => store?.get(userId), [store, userId]);
  const item = useSyncExternalStore(subscribe, get);
  return useMemo(() => {
    const presence = currentPresence(item);
    return item && presence
      ? {
          presence,
          status: item.statusMsg,
          active: item.currentlyActive,
          lastActiveTs: item.lastActiveTs,
        }
      : undefined;
  }, [item]);
};

/**
 * Whether a profile shows a badge for this presence: as before, for
 * everyone the homeserver has presence for, but not for an offline user it
 * knows nothing more about (no last activity, no status message), which is
 * how a homeserver answers for a user who never had any.
 */
export const profileBadge = (presence: UserPresence | undefined): UserPresence | undefined =>
  presence && (presence.presence !== Presence.Offline || presence.lastActiveTs || presence.status)
    ? presence
    : undefined;

/** How long the rows in view have to stay put before they are asked about first. */
const SHOWN_SETTLE = 300;

/**
 * The presence of a room's members while its member list is on screen:
 * every joined member is asked about, the ones in `shown` (the rows in view)
 * first, and the rows in view also when they are not joined. Members not
 * heard from yet are left out. Nothing is asked while the page is hidden.
 */
export const useRoomPresence = (
  roomId: string,
  shown: readonly string[]
): ReadonlyMap<string, Presence> => {
  const visible = usePageVisible();
  const store = usePresenceStore(visible ? { roomId } : undefined);

  // Scrolling changes the rows in view many times a second; the backend
  // hears about them once they settle.
  const shownKey = shown.join('\n');
  const [settled, setSettled] = useState(shownKey);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(shownKey), SHOWN_SETTLE);
    return () => clearTimeout(timer);
  }, [shownKey]);
  const users = useMemo(() => settled.split('\n').filter(Boolean), [settled]);
  const rows = usePresenceStore(visible && users.length > 0 ? { users } : undefined);

  // The room's stream carries its joined members; the rows' stream also
  // those in view who are not, such as invited members.
  const joined = useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.all ?? noItems);
  const inView = useSyncExternalStore(rows?.subscribe ?? noSubscribe, rows?.all ?? noItems);
  return useMemo(
    () =>
      new Map(
        [...inView, ...joined].flatMap((item) => {
          const presence = currentPresence(item);
          return presence ? [[item.userId, presence] as const] : [];
        })
      ),
    [joined, inView]
  );
};

export const usePresenceLabel = (): Record<Presence, string> =>
  useMemo(
    () => ({
      [Presence.Online]: 'Active',
      [Presence.Unavailable]: 'Busy',
      [Presence.Offline]: 'Away',
    }),
    []
  );
