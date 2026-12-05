/// <reference lib="WebWorker" />

import { localMediaId, mediaOwner, withoutMediaOwner } from './sw-local';
import { mediaSessionFor } from './sw-media-sessions';

export type {};
declare const self: ServiceWorkerGlobalScope;

// The service worker lets pages load Matrix media by plain address: it adds
// the access token to media requests. The backend's account workers write
// each account's media session into the store below. Developer Tools can
// read that same session on demand to copy its token.

self.addEventListener('install', () => {
  self.skipWaiting();
});

function isMediaRequest(url: string): boolean {
  const { pathname } = new URL(url);
  return (
    pathname.startsWith('/_matrix/client/v1/media/download') ||
    pathname.startsWith('/_matrix/client/v1/media/thumbnail')
  );
}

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

function localMedia(slot: string, signIn: string | undefined, mediaId: string): Promise<Response> {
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
    channel.postMessage({ t: 'get', id, mediaId, signIn });
  });
}

function fetchConfig(token: string): RequestInit {
  return {
    headers: {
      Authorization: `Bearer ${token}`,
    },
    // Private media: never kept by the browser, for this or another account.
    cache: 'no-store',
  };
}

/** The homeserver's answer, as the page gets it: not kept by the browser. */
const unstored = (response: Response): Response => {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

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
      const { slot, signIn } = mediaOwner(url);
      if (mediaId !== undefined) {
        return slot ? localMedia(slot, signIn, mediaId) : notFound();
      }
      const target = withoutMediaOwner(url);
      // Only a request that names its account and sign-in gets a token.
      const session = await mediaSessionFor(target, slot, signIn);
      if (!session) return fetch(target, { cache: 'no-store' });

      // Kept only while the sign-in still holds its row: an answer that
      // arrives after it was signed out is dropped.
      const stillOwned = async () => (await mediaSessionFor(target, slot, signIn)) !== undefined;
      const response = await fetch(target, fetchConfig(session.accessToken));
      if (response.status !== 401) {
        return (await stillOwned()) ? unstored(response) : notFound();
      }

      // A refreshed token of the same sign-in, never another's.
      const renewed = await mediaSessionFor(target, slot, signIn);
      if (!renewed || renewed.accessToken === session.accessToken) return unstored(response);
      const retried = await fetch(target, fetchConfig(renewed.accessToken));
      return (await stillOwned()) ? unstored(retried) : notFound();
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
