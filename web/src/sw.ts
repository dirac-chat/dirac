/// <reference lib="WebWorker" />

import { localMediaAccount, localMediaId } from './sw-local';
import { mediaSessionFor } from './sw-media-sessions';

export type {};
declare const self: ServiceWorkerGlobalScope;

// The service worker lets pages load Matrix media by plain address: it adds
// the access token to media requests. The backend's account workers write
// each account's media session into the store below; the token never passes
// through a page.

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
  const { url, method } = event.request;

  if (method !== 'GET') return;
  // Requests that already carry a token are left alone.
  if (event.request.headers.has('Authorization')) return;
  if (!event.clientId) return;
  if (!isMediaRequest(url)) return;

  event.respondWith(
    (async () => {
      const mediaId = localMediaId(url);
      if (mediaId !== undefined) {
        // Only the account the address names has the file. With two accounts
        // on one homeserver, the homeserver alone does not say which.
        const slot = localMediaAccount(url);
        return slot ? localMedia(slot, mediaId) : notFound();
      }
      const session = await mediaSessionFor(url);
      if (!session) return fetch(event.request);

      const response = await fetch(url, fetchConfig(session.accessToken));
      if (response.status !== 401) return response;

      // The token was refreshed since it was read.
      const renewed = await mediaSessionFor(url);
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
