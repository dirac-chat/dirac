/// <reference lib="WebWorker" />

import type { SWSessionMessage } from './sw-session';

export type {};
declare const self: ServiceWorkerGlobalScope;

self.addEventListener('install', () => {
  self.skipWaiting();
});

type SessionInfo = {
  accessToken: string;
  baseUrl: string;
};

type PersistedClientSession = SessionInfo & {
  clientId: string;
  updatedAt: number;
};

const SESSION_DB_NAME = 'cinny-sw';
const SESSION_DB_VERSION = 1;
const SESSION_STORE_NAME = 'client_media_sessions';

const sessions = new Map<string, SessionInfo>();

let sessionDbPromise: Promise<IDBDatabase> | undefined;

function openSessionDb(): Promise<IDBDatabase> {
  if (sessionDbPromise) return sessionDbPromise;

  sessionDbPromise = new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;

    try {
      request = indexedDB.open(SESSION_DB_NAME, SESSION_DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }

    request.onupgradeneeded = () => {
      const db = request.result;

      if (!db.objectStoreNames.contains(SESSION_STORE_NAME)) {
        db.createObjectStore(SESSION_STORE_NAME, { keyPath: 'clientId' });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onclose = () => {
        sessionDbPromise = undefined;
      };
      resolve(db);
    };
    request.onerror = () => {
      sessionDbPromise = undefined;
      reject(request.error ?? new Error('Failed to open service worker session database'));
    };
  });

  return sessionDbPromise;
}

function runRequest<T>(
  mode: IDBTransactionMode,
  execute: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return openSessionDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(SESSION_STORE_NAME, mode);
        const store = transaction.objectStore(SESSION_STORE_NAME);
        const request = execute(store);

        request.onsuccess = () => {
          resolve(request.result);
        };
        request.onerror = () => {
          reject(request.error ?? new Error('Service worker session request failed'));
        };
        transaction.onerror = () => {
          reject(transaction.error ?? new Error('Service worker session transaction failed'));
        };
        transaction.onabort = () => {
          reject(transaction.error ?? new Error('Service worker session transaction aborted'));
        };
      })
  );
}

async function putClientSession(session: PersistedClientSession): Promise<void> {
  await runRequest('readwrite', (store) => store.put(session));
}

async function getClientSession(clientId: string): Promise<SessionInfo | undefined> {
  const session = await runRequest<PersistedClientSession | undefined>('readonly', (store) =>
    store.get(clientId)
  );

  if (!session) {
    return undefined;
  }

  return {
    accessToken: session.accessToken,
    baseUrl: session.baseUrl,
  };
}

async function deleteClientSession(clientId: string): Promise<void> {
  await runRequest('readwrite', (store) => store.delete(clientId));
}

async function listClientSessionIds(): Promise<string[]> {
  return runRequest('readonly', (store) => store.getAllKeys()).then((keys) =>
    keys.map((key) => String(key))
  );
}

async function cleanupDeadClients() {
  const activeClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const activeIds = new Set(activeClients.map((c) => c.id));

  Array.from(sessions.keys()).forEach((id) => {
    if (!activeIds.has(id)) {
      sessions.delete(id);
    }
  });

  try {
    const persistedIds = await listClientSessionIds();

    await Promise.all(
      persistedIds.map(async (id) => {
        if (!activeIds.has(id)) {
          await deleteClientSession(id);
        }
      })
    );
  } catch {
    // IndexedDB is optional. Falling back to in-memory sessions keeps media auth working
    // until the worker is restarted again.
  }
}

self.addEventListener('message', (event: ExtendableMessageEvent) => {
  const client = event.source as Client | null;
  if (!client) return;

  const message = event.data as SWSessionMessage | undefined;
  if (!message) return;

  event.waitUntil(
    (async () => {
      await cleanupDeadClients();

      if (message.type === 'setSession') {
        const session = {
          accessToken: message.accessToken,
          baseUrl: message.baseUrl,
        };

        sessions.set(client.id, session);

        try {
          await putClientSession({
            clientId: client.id,
            updatedAt: Date.now(),
            ...session,
          });
        } catch {
          // IndexedDB persistence is best-effort. Keep the in-memory cache even if IDB fails.
        }
        return;
      }

      if (message.type === 'clearSession') {
        sessions.delete(client.id);

        try {
          await deleteClientSession(client.id);
        } catch {
          // Best-effort cleanup only.
        }
      }
    })()
  );
});

function validMediaRequest(url: string, baseUrl: string): boolean {
  const downloadUrl = new URL('/_matrix/client/v1/media/download', baseUrl);
  const thumbnailUrl = new URL('/_matrix/client/v1/media/thumbnail', baseUrl);

  return url.startsWith(downloadUrl.href) || url.startsWith(thumbnailUrl.href);
}

function isMediaRequest(url: string): boolean {
  const { pathname } = new URL(url);
  return (
    pathname.startsWith('/_matrix/client/v1/media/download') ||
    pathname.startsWith('/_matrix/client/v1/media/thumbnail')
  );
}

function fetchConfig(token: string): RequestInit {
  return {
    headers: {
      Authorization: `Bearer ${token}`,
    },
    cache: 'default',
  };
}

self.addEventListener('fetch', (event: FetchEvent) => {
  const { url, method } = event.request;

  if (method !== 'GET') return;
  // Blob loaders already authorize their requests and own cancellation. Let
  // the browser execute those unchanged; this bridge serves plain image URLs.
  if (event.request.headers.has('Authorization')) return;
  if (!event.clientId) return;
  if (!isMediaRequest(url)) return;

  event.respondWith(
    (async () => {
      let session = sessions.get(event.clientId);

      if (!session) {
        try {
          session = await getClientSession(event.clientId);
        } catch {
          session = undefined;
        }

        if (session) {
          sessions.set(event.clientId, session);
        }
      }

      if (!session || !validMediaRequest(url, session.baseUrl)) {
        return fetch(event.request);
      }

      return fetch(url, fetchConfig(session.accessToken));
    })()
  );
});

self.addEventListener('activate', (event: ExtendableEvent) => {
  event.waitUntil(
    (async () => {
      await self.clients.claim();
      await cleanupDeadClients();
    })()
  );
});
