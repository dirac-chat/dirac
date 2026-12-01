// A page with nothing but the backend: the transport, the client and the
// replica, driven from outside by `backend.browser.mjs`.

import { BackendClient } from '../src/backend/client';
import type { Commands, Streams } from '../src/backend/protocol.gen';
import { KeyedStore, ListStore, Replica, StreamStore, ValueStore } from '../src/backend/replica';
import { WebTransport, sharedWorkersAvailable } from '../src/backend/webTransport';

const fatal: string[] = [];
/** What the workers said about other versions of the app. */
const versions = { updated: false, blocked: false };
const client = new BackendClient(
  new WebTransport({
    onFatal: (worker, error) => fatal.push(`${worker}: ${error}`),
    onUpdated: () => {
      versions.updated = true;
    },
    onBlocked: () => {
      versions.blocked = true;
    },
  })
);
const replica = new Replica(client, { linger: 0 });
const open = new Map<number, StreamStore>();
let nextHandle = 1;

const read = (store: StreamStore) => {
  const state = { status: store.status, error: store.error?.message };
  if (store instanceof ValueStore) return { ...state, value: store.get() };
  if (store instanceof KeyedStore) return { ...state, items: store.all() };
  if (store instanceof ListStore) return { ...state, items: store.items() };
  return state;
};

const api = {
  sharedWorkers: sharedWorkersAvailable(),
  fatal,
  versions,
  request: <M extends keyof Commands>(method: M, params: Commands[M]['params'], account?: string) =>
    client.request(method, params, account),
  open: <S extends keyof Streams>(stream: S, params: Streams[S]['params'], account?: string) => {
    const store: StreamStore = replica.store(stream, params, account);
    replica.retain(store);
    const handle = nextHandle;
    nextHandle += 1;
    open.set(handle, store);
    return handle;
  },
  read: (handle: number) => {
    const store = open.get(handle);
    return store ? read(store) : undefined;
  },
  close: (handle: number) => {
    const store = open.get(handle);
    if (store) replica.release(store);
    open.delete(handle);
  },
};

declare global {
  interface Window {
    backendHarness: typeof api;
  }
}
window.backendHarness = api;
