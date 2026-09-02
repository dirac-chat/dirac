import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { ClientEvent, MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import { getRecentEmojis } from '../plugins/recent-emoji';
import { getAccountData } from '../utils/room';
import { AccountDataEvent } from '../../types/matrix/accountData';
import { IEmoji } from '../plugins/emoji';
import { PackImageReader } from '../plugins/custom-emoji';

export type RecentEmojiList = Array<IEmoji | PackImageReader>;

// One account-data subscription and one parsed list per client, shared by
// every mount. The hook used to subscribe per component, and every rendered
// message row mounts it for its hover toolbar: with a full timeline that was
// 50+ listeners on the client's `accountData` event (the SDK warns past 50),
// each of them re-parsing the account-data event on every update.
type RecentEmojiStore = {
  listeners: Set<() => void>;
  // The account-data event the cached list was parsed from. The SDK creates a
  // new MatrixEvent whenever the content changes, so identity is the cache key
  // and a stale list can never be served after an update, subscribed or not.
  sourceEvent: MatrixEvent | undefined;
  list: RecentEmojiList;
  handleAccountData: (event: MatrixEvent) => void;
};

const stores = new WeakMap<MatrixClient, RecentEmojiStore>();

const EMPTY: RecentEmojiList = [];

const getStore = (mx: MatrixClient): RecentEmojiStore => {
  let store = stores.get(mx);
  if (!store) {
    const created: RecentEmojiStore = {
      listeners: new Set(),
      sourceEvent: undefined,
      list: EMPTY,
      handleAccountData: (event) => {
        if (event.getType() !== AccountDataEvent.ElementRecentEmoji) return;
        created.listeners.forEach((listener) => listener());
      },
    };
    stores.set(mx, created);
    store = created;
  }
  return store;
};

export const getRecentEmojiSnapshot = (mx: MatrixClient): RecentEmojiList => {
  const store = getStore(mx);
  const sourceEvent = getAccountData(mx, AccountDataEvent.ElementRecentEmoji);
  if (store.sourceEvent !== sourceEvent || store.list === EMPTY) {
    store.sourceEvent = sourceEvent;
    store.list = getRecentEmojis(mx);
  }
  return store.list;
};

export const subscribeRecentEmoji = (mx: MatrixClient, listener: () => void): (() => void) => {
  const store = getStore(mx);
  store.listeners.add(listener);
  if (store.listeners.size === 1) {
    mx.on(ClientEvent.AccountData, store.handleAccountData);
  }
  return () => {
    store.listeners.delete(listener);
    if (store.listeners.size === 0) {
      mx.removeListener(ClientEvent.AccountData, store.handleAccountData);
    }
  };
};

export const useRecentEmoji = (mx: MatrixClient, limit?: number): RecentEmojiList => {
  const subscribe = useCallback((listener: () => void) => subscribeRecentEmoji(mx, listener), [mx]);
  const getSnapshot = useCallback(() => getRecentEmojiSnapshot(mx), [mx]);
  const all = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // `limit` applies after unknown entries are dropped, so a short list is
  // filled from further down the ranking. The old hook sliced before dropping.
  return useMemo(() => (limit === undefined ? all : all.slice(0, limit)), [all, limit]);
};
