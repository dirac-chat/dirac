import React, {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import { awaitCreatedRoom } from '../app/state/createdRooms';
import { BackendClient, BackendError, RequestOptions, StreamName } from './client';
import { Commands, Streams } from './protocol.gen';
import { freshSessionVerification, shownSession } from './sessionTrust';
import {
  ItemOf,
  KeyedStore,
  KeyedStream,
  ListStore,
  ListStream,
  Replica,
  StoreFor,
  StreamStatus,
  StreamStore,
  ValueStore,
  ValueStream,
  stableKey,
} from './replica';

const ReplicaContext = createContext<Replica | null>(null);

/** Makes the backend available to everything below it. */
export function BackendProvider({ replica, children }: { replica: Replica; children: ReactNode }) {
  return <ReplicaContext.Provider value={replica}>{children}</ReplicaContext.Provider>;
}

export const useReplica = (): Replica => {
  const replica = useContext(ReplicaContext);
  if (!replica) throw new Error('No backend provided');
  return replica;
};

export const useBackend = (): BackendClient => useReplica().client;

type AccountOf = { account: string; signIn: string | undefined };

const AccountContext = createContext<AccountOf | null>(null);

/**
 * Sets the account that everything below it acts as, and the sign-in of it
 * that it shows: commands and streams below are for that sign-in alone.
 */
export function AccountProvider({
  account,
  signIn,
  children,
}: {
  account: string;
  signIn?: string;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ account, signIn }), [account, signIn]);
  return <AccountContext.Provider value={value}>{children}</AccountContext.Provider>;
}

/** The account this part of the UI shows: an MXID. */
export const useAccount = (): string => {
  const value = useContext(AccountContext);
  if (!value) throw new Error('No account provided');
  return value.account;
};

/** The account this part of the UI shows, where it shows one. */
export const useShownAccount = (): string | undefined => useContext(AccountContext)?.account;

/**
 * The sign-in this part of the UI shows (`AccountSummary.signIn`). What it
 * keeps or sends is that sign-in's: refused, and forgotten, once it is
 * over, also when the same user signs in again.
 */
export const useSignIn = (): string | undefined => useContext(AccountContext)?.signIn;

/** The sign-in a stream of `account` is for: the UI's own, for its account. */
const useSignInOf = (account: string | undefined): string | undefined => {
  const value = useContext(AccountContext);
  return value && account !== undefined && value.account === account ? value.signIn : undefined;
};

/**
 * Runs a command as the current account. The returned function keeps its
 * identity for as long as the account stays the same.
 */
export const useCommand = () => {
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  return useCallback(
    async <M extends keyof Commands>(
      method: M,
      params: Commands[M]['params'],
      options?: RequestOptions
    ): Promise<Commands[M]['result']> => {
      const result = await replica.client.request(method, params, account, { signIn, ...options });
      if (method === 'room.create') {
        // Known before anything opens the room: the sync can bring it later.
        const { roomId } = result as Commands['room.create']['result'];
        awaitCreatedRoom(account, roomId, replica.store('rooms', {}, account, signIn));
      }
      return result;
    },
    [replica, account, signIn]
  );
};

/** Runs a command as one account; what `useCommand` returns. */
export type RunCommand = ReturnType<typeof useCommand>;

/** Keeps a stream open while the component is mounted, and returns its store. */
const useStore = <S extends StreamName>(
  stream: S,
  params: Streams[S]['params'],
  account: string | undefined
): StoreFor<S> => {
  const replica = useReplica();
  const signIn = useSignInOf(account);
  const paramsKey = stableKey(params);
  const store = useMemo(
    () => replica.store(stream, params, account, signIn),
    // The parameters are compared by content: callers build them inline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [replica, stream, paramsKey, account, signIn]
  );
  useEffect(() => {
    const retained: StreamStore = store;
    replica.retain(retained);
    return () => replica.release(retained);
  }, [replica, store]);
  return store;
};

/** Keeps a stream open without re-rendering when it changes. */
export const useRetainStream = <S extends StreamName>(
  stream: S,
  params: Streams[S]['params'],
  account: string | undefined
): void => {
  useStore(stream, params, account);
};

/** The value of a value stream; `undefined` until its snapshot arrives. */
export const useStreamValue = <S extends ValueStream>(
  stream: S,
  params: Streams[S]['params'],
  account: string | undefined
): ItemOf<S> | undefined => {
  const store = useStore(stream, params, account) as unknown as ValueStore<ItemOf<S>>;
  return useSyncExternalStore(store.subscribe, store.get);
};

/** One item of a keyed stream. Re-renders only when that item changes. */
export const useStreamItem = <S extends KeyedStream>(
  stream: S,
  params: Streams[S]['params'],
  account: string | undefined,
  key: string
): ItemOf<S> | undefined => {
  const store = useStore(stream, params, account) as unknown as KeyedStore<ItemOf<S>>;
  const subscribe = useCallback(
    (listener: () => void) => store.subscribeKey(key, listener),
    [store, key]
  );
  const get = useCallback(() => store.get(key), [store, key]);
  return useSyncExternalStore(subscribe, get);
};

/**
 * Some items of a keyed stream, in the order of their keys. Re-renders only
 * when one of them changes, or arrives.
 */
export const useStreamItemsByKey = <S extends KeyedStream>(
  stream: S,
  params: Streams[S]['params'],
  account: string | undefined,
  keys: ReadonlyArray<string>
): ReadonlyArray<ItemOf<S> | undefined> => {
  const store = useStore(stream, params, account) as unknown as KeyedStore<ItemOf<S>>;
  // The keys are compared by content: callers build the list inline.
  const keysKey = keys.join('\n');
  const subscribe = useCallback(
    (listener: () => void) => {
      const offs = keysKey
        .split('\n')
        .filter(Boolean)
        .map((key) => store.subscribeKey(key, listener));
      return () => offs.forEach((off) => off());
    },
    [store, keysKey]
  );
  const cache = useRef<ReadonlyArray<ItemOf<S> | undefined>>([]);
  const get = useCallback(() => {
    const next = keysKey
      .split('\n')
      .filter(Boolean)
      .map((key) => store.get(key));
    const prev = cache.current;
    if (prev.length === next.length && prev.every((item, index) => item === next[index])) {
      return prev;
    }
    cache.current = next;
    return next;
  }, [store, keysKey]);
  return useSyncExternalStore(subscribe, get);
};

/**
 * Looks items of a keyed stream up without re-rendering when they change.
 * For names and the like that are read while rendering something else.
 */
export const useStreamLookup = <S extends KeyedStream>(
  stream: S,
  params: Streams[S]['params'],
  account: string | undefined
): ((key: string) => ItemOf<S> | undefined) => {
  const store = useStore(stream, params, account) as unknown as KeyedStore<ItemOf<S>>;
  return store.get;
};

/** Every item of a keyed stream. Re-renders on every change to any of them. */
export const useStreamItems = <S extends KeyedStream>(
  stream: S,
  params: Streams[S]['params'],
  account: string | undefined
): ReadonlyArray<ItemOf<S>> => {
  const store = useStore(stream, params, account) as unknown as KeyedStore<ItemOf<S>>;
  return useSyncExternalStore(store.subscribe, store.all);
};

const NO_ITEMS: ReadonlyArray<never> = [];
const NO_SUBSCRIPTION = () => () => undefined;

/**
 * Every item of a keyed stream that something else keeps open (the rail
 * keeps every signed-in account's rooms and spaces), read without opening
 * it: nothing when `held` is false.
 */
export const useHeldStreamItems = <S extends KeyedStream>(
  stream: S,
  params: Streams[S]['params'],
  account: string | undefined,
  held: boolean
): ReadonlyArray<ItemOf<S>> => {
  const replica = useReplica();
  const signIn = useSignInOf(account);
  const paramsKey = stableKey(params);
  const store = useMemo(
    () =>
      held
        ? (replica.store(stream, params, account, signIn) as unknown as KeyedStore<ItemOf<S>>)
        : undefined,
    // The parameters are compared by content: callers build them inline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [replica, stream, paramsKey, account, signIn, held]
  );
  const getNone = useCallback(() => NO_ITEMS, []);
  return useSyncExternalStore(store?.subscribe ?? NO_SUBSCRIPTION, store?.all ?? getNone);
};

/**
 * Every item of one keyed stream opened once per set of parameters: one list
 * per set, in the order the sets were given. For reading the same thing from
 * several rooms at once.
 */
export const useStreamItemsOfMany = <S extends KeyedStream>(
  stream: S,
  paramsList: ReadonlyArray<Streams[S]['params']>,
  account: string | undefined
): ReadonlyArray<ReadonlyArray<ItemOf<S>>> => {
  const replica = useReplica();
  const signIn = useSignInOf(account);
  const paramsKey = stableKey(paramsList);
  const stores = useMemo(
    () =>
      paramsList.map(
        (params) =>
          replica.store(stream, params, account, signIn) as unknown as KeyedStore<ItemOf<S>>
      ),
    // The parameters are compared by content: callers build them inline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [replica, stream, paramsKey, account, signIn]
  );
  useEffect(() => {
    stores.forEach((store) => replica.retain(store));
    return () => stores.forEach((store) => replica.release(store));
  }, [replica, stores]);

  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = stores.map((store) => store.subscribe(listener));
      return () => stops.forEach((stop) => stop());
    },
    [stores]
  );
  // Each store hands out the same list until it changes, so the combined
  // list is rebuilt only when one of them did.
  const get = useMemo(() => {
    let last: ReadonlyArray<ReadonlyArray<ItemOf<S>>> = [];
    return () => {
      const lists = stores.map((store) => store.all());
      if (lists.length === last.length && lists.every((list, index) => list === last[index])) {
        return last;
      }
      last = lists;
      return last;
    };
  }, [stores]);
  return useSyncExternalStore(subscribe, get);
};

/**
 * The value of one value stream opened once per set of parameters, in the
 * order the sets were given; `undefined` for one whose snapshot has not
 * arrived. For reading the same thing about several rooms at once.
 */
export const useStreamValuesOfMany = <S extends ValueStream>(
  stream: S,
  paramsList: ReadonlyArray<Streams[S]['params']>,
  account: string | undefined
): ReadonlyArray<ItemOf<S> | undefined> => {
  const replica = useReplica();
  const signIn = useSignInOf(account);
  const paramsKey = stableKey(paramsList);
  const stores = useMemo(
    () =>
      paramsList.map(
        (params) =>
          replica.store(stream, params, account, signIn) as unknown as ValueStore<ItemOf<S>>
      ),
    // The parameters are compared by content: callers build them inline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [replica, stream, paramsKey, account, signIn]
  );
  useEffect(() => {
    stores.forEach((store) => replica.retain(store));
    return () => stores.forEach((store) => replica.release(store));
  }, [replica, stores]);

  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = stores.map((store) => store.subscribe(listener));
      return () => stops.forEach((stop) => stop());
    },
    [stores]
  );
  const get = useMemo(() => {
    let last: ReadonlyArray<ItemOf<S> | undefined> = [];
    return () => {
      const values = stores.map((store) => store.get());
      if (values.length === last.length && values.every((value, index) => value === last[index])) {
        return last;
      }
      last = values;
      return last;
    };
  }, [stores]);
  return useSyncExternalStore(subscribe, get);
};

/**
 * Reads a value stream once, outside rendering: its value, or the first one
 * it sends. `undefined` when the stream ends, or sends nothing within `wait`
 * milliseconds.
 */
export const useReadStreamValue = () => {
  const replica = useReplica();
  const context = useContext(AccountContext);
  return useCallback(
    <S extends ValueStream>(
      stream: S,
      params: Streams[S]['params'],
      account: string | undefined,
      wait = 2000
    ): Promise<ItemOf<S> | undefined> => {
      const signIn = context && context.account === account ? context.signIn : undefined;
      const store = replica.store(stream, params, account, signIn) as unknown as ValueStore<
        ItemOf<S>
      >;
      replica.retain(store);
      return new Promise((resolve) => {
        let done = false;
        let stop = () => undefined as void;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          stop();
          replica.release(store);
          resolve(store.get());
        };
        timer = setTimeout(finish, wait);
        stop = store.subscribe(() => {
          if (store.status !== 'loading') finish();
        });
        if (store.status !== 'loading') finish();
      });
    },
    [replica, context]
  );
};

/** How many items a keyed stream has. Re-renders only when the count changes. */
export const useStreamSize = <S extends KeyedStream>(
  stream: S,
  params: Streams[S]['params'],
  account: string | undefined
): number => {
  const store = useStore(stream, params, account) as unknown as KeyedStore<ItemOf<S>>;
  const get = useCallback(() => store.size, [store]);
  return useSyncExternalStore(store.subscribe, get);
};

/** The items of a list stream, in order. */
export const useStreamList = <S extends ListStream>(
  stream: S,
  params: Streams[S]['params'],
  account: string | undefined
): ReadonlyArray<ItemOf<S>> => {
  const store = useStore(stream, params, account) as unknown as ListStore<ItemOf<S>>;
  return useSyncExternalStore(store.subscribe, store.items);
};

/** Whether a stream has delivered its first snapshot, or has ended. */
export const useStreamStatus = <S extends StreamName>(
  stream: S,
  params: Streams[S]['params'],
  account: string | undefined
): StreamStatus => {
  const store: StreamStore = useStore(stream, params, account);
  const get = useCallback(() => store.status, [store]);
  return useSyncExternalStore(store.subscribe, get);
};

/** Why a stream has ended, until it is there again. */
export const useStreamError = <S extends StreamName>(
  stream: S,
  params: Streams[S]['params'],
  account: string | undefined
): BackendError | undefined => {
  const store: StreamStore = useStore(stream, params, account);
  const get = useCallback(() => store.error, [store]);
  return useSyncExternalStore(store.subscribe, get);
};

/**
 * The account's session as last read, for display: during a recheck (a
 * replacement snapshot pending after a lost message, or the backend reading
 * this device's verification again, as after a reconnect) the verification
 * shown stays the last one read, with `rechecking` set. Never decide
 * anything on it: decisions use `useSessionVerification`.
 */
export const useShownSessionVerification = (account: string | undefined) => {
  const session = useStreamValue('session', {}, account);
  const status = useStreamStatus('session', {}, account);
  return useMemo(() => shownSession(session, status === 'ready'), [session, status]);
};

/**
 * This device's verification as proven now, for every decision that rests on
 * it; see `freshSessionVerification`.
 */
export const useSessionVerification = (account: string | undefined) => {
  const shown = useShownSessionVerification(account);
  return useMemo(() => freshSessionVerification(shown), [shown]);
};
