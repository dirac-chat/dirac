/// <reference lib="WebWorker" />

import { localMediaAccount, localMediaId } from './sw-local';

export type {};
declare const self: ServiceWorkerGlobalScope;

// The service worker lets pages load Matrix media by plain address: it adds
// the access token to media requests. The backend's account workers write
// each account's media session into the store below; the token never passes
// through a page.

self.addEventListener('install', () => {
  self.skipWaiting();
});

type MediaSession = {
  /** The account the session belongs to. */
  slot: string;
  baseUrl: string;
  accessToken: string;
};

// Shared with the backend's web host (`backend/host-web/src/glue.js`).
const SESSION_DB_NAME = 'dirac-sw';
const SESSION_DB_VERSION = 2;
const SESSION_STORE_NAME = 'media_sessions';

/** How long sessions read from the store are used before reading again. */
const SESSION_CACHE_MS = 5000;

let cached: { at: number; sessions: MediaSession[] } | undefined;

function readSessions(): Promise<MediaSession[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(SESSION_DB_NAME, SESSION_DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      Array.from(db.objectStoreNames).forEach((name) => db.deleteObjectStore(name));
      db.createObjectStore(SESSION_STORE_NAME, { keyPath: 'slot' });
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const request = db
        .transaction(SESSION_STORE_NAME, 'readonly')
        .objectStore(SESSION_STORE_NAME)
        .getAll();
      request.onsuccess = () => {
        db.close();
        resolve(request.result as MediaSession[]);
      };
      request.onerror = () => {
        db.close();
        reject(request.error);
      };
    };
  });
}

async function loadSessions(fresh = false): Promise<MediaSession[]> {
  if (!fresh && cached && Date.now() - cached.at < SESSION_CACHE_MS) return cached.sessions;
  try {
    cached = { at: Date.now(), sessions: await readSessions() };
  } catch {
    // Without the store there is nothing to add; the request goes out as it is.
    cached = { at: Date.now(), sessions: [] };
  }
  return cached.sessions;
}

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

// The token only ever goes to the homeserver it belongs to.
const sessionFor = (url: string, sessions: MediaSession[]): MediaSession | undefined =>
  sessions.find((session) => validMediaRequest(url, session.baseUrl));

// Files the send queue holds for messages that are not sent yet have
// addresses on this server. Only the account's own worker can read them,
// from the account's stores; it answers on a channel of its own
// (`backend/host-web/src/lib.rs`).
/** How long the account's worker has to answer. */
const LOCAL_PATIENCE_MS = 10_000;

type LocalAnswer = {
  t: 'got';
  id: string;
  ok: boolean;
  data?: Uint8Array<ArrayBuffer>;
  mimeType?: string;
};

const notFound = () => new Response(null, { status: 404 });

function localMedia(slot: string, mediaId: string): Promise<Response> {
  return new Promise((resolve) => {
    const channel = new BroadcastChannel(`dirac-media-${slot}`);
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const done = (response: Response) => {
      channel.close();
      resolve(response);
    };
    const timer = setTimeout(() => done(notFound()), LOCAL_PATIENCE_MS);
    channel.onmessage = (event: MessageEvent<LocalAnswer>) => {
      const answer = event.data;
      if (answer?.t !== 'got' || answer.id !== id) return;
      clearTimeout(timer);
      if (!answer.ok || !answer.data) {
        done(notFound());
        return;
      }
      done(
        new Response(answer.data, {
          headers: {
            'Content-Type': answer.mimeType ?? 'application/octet-stream',
            'Content-Security-Policy': "default-src 'none'; sandbox",
            'X-Content-Type-Options': 'nosniff',
            // The file leaves the device once it is uploaded; nothing keeps
            // a copy of it under this address.
            'Cache-Control': 'no-store',
          },
        })
      );
    };
    channel.postMessage({ t: 'get', id, mediaId });
  });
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
  const { url, method, mode } = event.request;

  if (method !== 'GET' || !isMediaRequest(url)) return;
  if (mode === 'navigate' && new URL(url).origin === self.location.origin) {
    event.respondWith(
      (async () => {
        const response = await fetch(event.request);
        if (!response.ok) return notFound();
        return new Response(response.body, {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': 'attachment',
            'Content-Security-Policy': "default-src 'none'; sandbox",
            'X-Content-Type-Options': 'nosniff',
          },
        });
      })()
    );
    return;
  }
  // Requests that already carry a token are left alone.
  if (event.request.headers.has('Authorization')) return;
  if (!event.clientId) return;

  event.respondWith(
    (async () => {
      const mediaId = localMediaId(url);
      if (mediaId !== undefined) {
        // Only the account the address names has the file. With two accounts
        // on one homeserver, the homeserver alone does not say which.
        const slot = localMediaAccount(url);
        return slot ? localMedia(slot, mediaId) : notFound();
      }
      // An account that just logged in is not in the cached list yet.
      const session =
        sessionFor(url, await loadSessions()) ?? sessionFor(url, await loadSessions(true));
      if (!session) return fetch(event.request);

      const response = await fetch(url, fetchConfig(session.accessToken));
      if (response.status !== 401) return response;

      // The token was refreshed since it was read.
      const renewed = sessionFor(url, await loadSessions(true));
      if (!renewed || renewed.accessToken === session.accessToken) return response;
      return fetch(url, fetchConfig(renewed.accessToken));
    })()
  );
});

self.addEventListener('activate', (event: ExtendableEvent) => {
  event.waitUntil(self.clients.claim());
});

// A page loaded past the worker (a hard reload) is not controlled by it, and
// its media requests would go out without a token. It asks to be taken over.
self.addEventListener('message', (event: ExtendableMessageEvent) => {
  if ((event.data as { type?: string } | null)?.type === 'claim') {
    event.waitUntil(self.clients.claim());
  }
});
