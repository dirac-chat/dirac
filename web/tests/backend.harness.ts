// A page with nothing but the backend: the transport, the client and the
// replica, driven from outside by `backend.browser.mjs`.

import { BackendClient } from '../src/backend/client';
import type { AccountSummary, Commands, Streams } from '../src/backend/protocol.gen';
import { KeyedStore, ListStore, Replica, StreamStore, ValueStore } from '../src/backend/replica';
import { WebTransport, sharedWorkersAvailable } from '../src/backend/webTransport';
import {
  type AppBackend,
  BackendStartError,
  onStartWait,
  startBackend,
} from '../src/app/state/backend';
import { PROTOCOL_VERSION } from '../src/backend/protocol.gen';
import { BUILD } from '../src/backend/workerControl';

const fatal: string[] = [];
// Every `uploadProgress` event, by the upload's name.
const progress = new Map<string, { current: number; total: number }[]>();
/** What the workers said about other versions of the app. */
const versions = { updated: false, blocked: false, blockedForCall: false };
// Made on first use: a page that only starts the app's backend (`startApp`)
// runs no transport of its own.
let made: { client: BackendClient; replica: Replica } | undefined;
const harness = () => {
  if (!made) {
    const client = new BackendClient(
      new WebTransport({
        onFatal: (worker, error) => fatal.push(`${worker}: ${error}`),
        onUpdated: () => {
          versions.updated = true;
        },
        onBlocked: (why) => {
          versions.blocked = true;
          versions.blockedForCall = why === 'call';
        },
      })
    );
    client.onEvent((event) => {
      if (event.kind !== 'uploadProgress') return;
      const data = event.data as { progress: string; current: number; total: number };
      const seen = progress.get(data.progress) ?? [];
      seen.push({ current: data.current, total: data.total });
      progress.set(data.progress, seen);
    });
    made = { client, replica: new Replica(client, { linger: 0 }) };
  }
  return made;
};
const open = new Map<number, StreamStore>();
let nextHandle = 1;
let nextRequest = 1;
const pending = new Map<number, string>();

const read = (store: StreamStore) => {
  const state = { status: store.status, error: store.error?.message };
  if (store instanceof ValueStore) return { ...state, value: store.get() };
  if (store instanceof KeyedStore) return { ...state, items: store.all() };
  if (store instanceof ListStore) return { ...state, items: store.items() };
  return state;
};

/** The app's backend (`startApp`), and why it was lost, each time. */
let app: AppBackend | undefined;
const appLost: string[] = [];
/** Why the app's start waited, each time it said. */
const startWaits: string[] = [];
onStartWait((wait) => {
  if (wait) startWaits.push(wait);
});

const api = {
  sharedWorkers: sharedWorkersAvailable(),
  /** The channel this build's workers talk over (see the host's `bus_name`). */
  bus: `dirac-backend:${BUILD}`,
  fatal,
  versions,
  request: async <M extends keyof Commands>(
    method: M,
    params: Commands[M]['params'],
    account?: string
  ) => {
    const id = nextRequest;
    nextRequest += 1;
    pending.set(id, method);
    try {
      return await harness().client.request(method, params, account);
    } finally {
      pending.delete(id);
    }
  },
  diagnostics: () => ({
    pending: [...pending.values()],
    streams: [...open].map(([handle, store]) => ({ handle, state: store.status })),
    fatal,
    startWaits: startWaits.slice(-5),
    appLost: appLost.slice(-5),
  }),
  /** A request given up after `silenceMs` without a word from the backend. */
  requestWithin: <M extends keyof Commands>(
    silenceMs: number,
    method: M,
    params: Commands[M]['params'],
    account?: string
  ) => harness().client.request(method, params, account, { silenceMs }),
  open: <S extends keyof Streams>(stream: S, params: Streams[S]['params'], account?: string) => {
    const { replica } = harness();
    const store: StreamStore = replica.store(stream, params, account, undefined);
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
  /**
   * Removes an account as the user's press does: for the sign-in the
   * account list shows for it (`accounts.remove` with `user`).
   */
  removeAsUser: async (account: string) => {
    const { replica, client } = harness();
    const store = replica.store('accounts', {}, undefined, undefined) as KeyedStore<AccountSummary>;
    replica.retain(store);
    try {
      // Listed, with its sign-in once it has one: just after a login the
      // list may not have it yet. An account whose worker has not reported
      // (still starting) shows none, as the backend does.
      const listed = () =>
        store.status === 'ready' ? store.all().find((each) => each.account === account) : undefined;
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const found = listed();
        if (found && (found.signIn !== undefined || found.phase !== 'ready')) break;
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
          setTimeout(resolve, 50);
        });
      }
      const summary = listed();
      return await client.request('accounts.remove', {
        account,
        reason: 'user',
        signIn: summary?.signIn,
      });
    } finally {
      replica.release(store);
    }
  },
  /** Hands the account's worker a file of this many bytes. */
  stageSize: (size: number, type: string, account: string) =>
    harness().client.stage(
      new Blob([new Uint8Array(size).map((_, i) => i % 251)], { type }),
      account
    ),
  /** The `uploadProgress` events of an upload so far. */
  progressOf: (name: string) => progress.get(name) ?? [],
  /** Hands the account's worker a file made of these bytes. */
  stage: (bytes: number[], type: string, account: string) =>
    harness().client.stage(new Blob([new Uint8Array(bytes)], { type }), account),
  /**
   * Asks an account's worker for a file its send queue holds, the way the
   * service worker does. Resolves to the bytes and type, or why there are none.
   */
  localMedia: (slot: string, mediaId: string) =>
    new Promise<{ bytes?: number[]; mimeType?: string; error?: string }>((resolve) => {
      const channel = new BroadcastChannel(`dirac-media-${slot}`);
      const id = `harness-${Math.random()}`;
      channel.onmessage = (event) => {
        const answer = event.data;
        if (answer?.t !== 'got' || answer.id !== id) return;
        channel.close();
        resolve(
          answer.ok
            ? { bytes: Array.from(answer.data as Uint8Array), mimeType: answer.mimeType }
            : { error: answer.error }
        );
      };
      channel.postMessage({ t: 'get', id, mediaId });
    }),
  close: (handle: number) => {
    const store = open.get(handle);
    if (store) harness().replica.release(store);
    open.delete(handle);
  },
  /**
   * Starts the backend as the app does, or again after it was lost, as
   * Retry does: the reason it gave when it could not, or the host's name.
   */
  startApp: async (): Promise<{ host?: string; reason?: string; message?: string }> => {
    try {
      app = await startBackend();
      const current = app;
      current.onLost((error) => appLost.push(error.reason));
      const hello = await current.client.request('app.hello', {
        protocolVersion: PROTOCOL_VERSION,
      });
      return { host: hello.host };
    } catch (error) {
      return {
        reason: error instanceof BackendStartError ? error.reason : 'failed',
        message: String((error as Error)?.message ?? error),
      };
    }
  },
  startWaits,
  /** The app's tab is in a call, or no longer (see `Transport.hold`). */
  holdApp: (holding: boolean) => app?.client.hold(holding),
  /** Breaks the app's hub as a panic would (development builds only). */
  breakApp: () =>
    app?.client.request('dirac.test.break' as keyof Commands, {} as never).then(
      () => 'answered',
      (error: Error) => error.message
    ),
  appLost,
};

declare global {
  interface Window {
    backendHarness: typeof api;
  }
}
window.backendHarness = api;
