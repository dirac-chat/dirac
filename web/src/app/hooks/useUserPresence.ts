import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useAccount, useReplica, useSignIn } from '../../backend/hooks';
import { KeyedStore, StoreFor, ValueStore, stableKey } from '../../backend/replica';
import { StreamName } from '../../backend/client';
import { OwnPresence, Streams, UserPresence as BackendPresence } from '../../backend/protocol.gen';
import { usePageVisible } from './usePageVisible';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';
import { Presence, UserPresence, currentPresence, keepPresence } from './presenceState';

/**
 * Whether presence is to be asked about now: while the page shows, unless
 * the user turned presence off.
 */
const usePresenceWanted = (): boolean => {
  const visible = usePageVisible();
  const [showPresence] = useSetting(settingsAtom, 'showPresence');
  return visible && showPresence;
};

export { Presence, presenceOf, currentPresence, profileBadge } from './presenceState';
export type { UserPresence } from './presenceState';

// A presence stream makes the backend talk to the homeserver for as long as
// it is open, so it closes as soon as nothing needs it, instead of lingering
// like other streams do.
const PRESENCE_LINGER = 100;

const NONE: readonly BackendPresence[] = [];
const noSubscribe = () => () => {};
const noItems = () => NONE;
const noValue = () => undefined;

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
  const signIn = useSignIn();
  const paramsKey = params && stableKey(params);
  const store = useMemo(
    () => (params ? replica.store(stream, params, account, signIn) : undefined),
    // The parameters are compared by content: callers build them inline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [replica, stream, paramsKey, account, signIn]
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

const OWN = {};

/**
 * What the account's homeserver makes of its presence: that it keeps none,
 * or does not take it. `undefined` until the backend said.
 */
export const useOwnPresence = (): OwnPresence | undefined => {
  const store = usePresenceStream('ownPresence', OWN) as unknown as
    | ValueStore<OwnPresence>
    | undefined;
  return useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.get ?? noValue);
};

const usePresenceStore = (params: Streams['presence']['params'] | undefined) =>
  usePresenceStream('presence', params) as unknown as KeyedStore<BackendPresence> | undefined;

/**
 * A user's presence while it is on screen, as a profile shows it. Nothing is
 * asked while the page is hidden; what was last known stays until the next
 * answer.
 */
export const useUserPresence = (userId: string): UserPresence | undefined => {
  const wanted = usePresenceWanted();
  const store = usePresenceStore(wanted ? { users: [userId] } : undefined);
  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribeKey(userId, listener) : () => {}),
    [store, userId]
  );
  const get = useCallback(() => store?.get(userId), [store, userId]);
  const answer = useSyncExternalStore(subscribe, get);
  const account = useAccount();
  const last = useRef<{ account?: string; item?: BackendPresence }>({});
  const kept = last.current.account === account ? last.current.item : undefined;
  const item = answer ?? (kept?.userId === userId ? kept : undefined);
  useEffect(() => {
    last.current = { account, item };
  }, [account, item]);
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

/** How long the rows in view have to stay put before they are asked about first. */
const SHOWN_SETTLE = 300;

/**
 * The presence of a room's members while its member list is on screen:
 * every joined member is asked about, the ones in `shown` (the rows in view)
 * first, and the rows in view also when they are not joined. Members not
 * answered for yet are left out, and those answered for with nothing have no
 * presence ([`keepPresence`]). Nothing is asked while the page is hidden:
 * what was last known stays until the next answer.
 */
export const useRoomPresence = (
  roomId: string,
  shown: readonly string[]
): ReadonlyMap<string, Presence | undefined> => {
  const wanted = usePresenceWanted();
  const store = usePresenceStore(wanted ? { roomId } : undefined);

  // Scrolling changes the rows in view many times a second; the backend
  // hears about them once they settle.
  const shownKey = shown.join('\n');
  const [settled, setSettled] = useState(shownKey);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(shownKey), SHOWN_SETTLE);
    return () => clearTimeout(timer);
  }, [shownKey]);
  const users = useMemo(() => settled.split('\n').filter(Boolean), [settled]);
  const rows = usePresenceStore(wanted && users.length > 0 ? { users } : undefined);

  // The room's stream carries its joined members; the rows' stream also
  // those in view who are not, such as invited members.
  const joined = useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.all ?? noItems);
  const inView = useSyncExternalStore(rows?.subscribe ?? noSubscribe, rows?.all ?? noItems);
  const account = useAccount();
  const key = `${account}/${roomId}`;
  const last = useRef<{ key: string; presence: ReadonlyMap<string, Presence | undefined> }>(
    undefined
  );
  const presence = useMemo(
    () =>
      keepPresence(last.current?.key === key ? last.current.presence : new Map(), [
        ...inView,
        ...joined,
      ]),
    [joined, inView, key]
  );
  useEffect(() => {
    last.current = { key, presence };
  }, [key, presence]);
  return presence;
};

/** The words for who is there, the same wherever a dot stands for them. */
export const usePresenceLabel = (): Record<Presence, string> =>
  useMemo(
    () => ({
      [Presence.Online]: 'Online',
      [Presence.Unavailable]: 'Away',
      [Presence.Offline]: 'Offline',
    }),
    []
  );
