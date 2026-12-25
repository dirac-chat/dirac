/// <reference lib="WebWorker" />

import { localMediaId, mediaOwner, withoutMediaOwner } from './sw-local';
import { mediaSessionFor } from './sw-media-sessions';
import { makeMediaFetch } from './sw-fetch';
import { addressForNotice, noticeOpens, openNotice } from './sw-notices';
import { passivePicture } from './sw-picture';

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

/** How long the account's worker has to renew a session the homeserver refused. */
const RENEW_PATIENCE_MS = 15_000;

/**
 * Asks the account's worker to renew the session of `signIn`, whose access
 * token `refused` the homeserver refused, and waits until it has, or has
 * failed, or its time is up. The worker hands the media sessions store the
 * token it holds afterwards; whether it is a new one is read there.
 */
function renewSession(slot: string, signIn: string | undefined, refused: string): Promise<void> {
  return new Promise((resolve) => {
    const channel = new BroadcastChannel(`dirac-media-${slot}`);
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      clearTimeout(timer);
      channel.close();
      resolve();
    };
    timer = setTimeout(done, RENEW_PATIENCE_MS);
    channel.onmessage = (event: MessageEvent<{ t?: string; id?: string }>) => {
      if (event.data?.t === 'renewed' && event.data.id === id) done();
    };
    channel.postMessage({ t: 'renew', id, refused, signIn });
  });
}

/** A media request, sent again while the homeserver cannot answer it now (`sw-fetch.ts`). */
const fetchMedia = makeMediaFetch((target, init) => fetch(target, init));

function fetchConfig(token: string, signal: AbortSignal): RequestInit {
  return {
    headers: {
      Authorization: `Bearer ${token}`,
    },
    // Private media: never kept by the browser, for this or another account.
    cache: 'no-store',
    // A picture the page no longer wants is not fetched on.
    signal,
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

  const answer = async (): Promise<Response> => {
    const mediaId = localMediaId(url);
    const { slot, signIn } = mediaOwner(url);
    if (mediaId !== undefined) {
      return slot ? localMedia(slot, signIn, mediaId) : notFound();
    }
    const target = withoutMediaOwner(url);
    const { signal } = event.request;
    // Only a request that names its account and sign-in gets a token.
    const session = await mediaSessionFor(target, slot, signIn);
    if (!session) return fetchMedia(target, { cache: 'no-store', signal });

    // Kept only while the sign-in still holds its row: an answer that
    // arrives after it was signed out is dropped.
    const stillOwned = async () => (await mediaSessionFor(target, slot, signIn)) !== undefined;
    const response = await fetchMedia(target, fetchConfig(session.accessToken, signal));
    if (response.status !== 401) {
      return (await stillOwned()) ? unstored(response) : notFound();
    }

    // A refreshed token of the same sign-in, never another's: one the
    // account's worker took meanwhile, or the one it renews now. Access
    // tokens run out every few minutes on some homeservers, and the
    // account's own requests may not have met the refusal yet.
    let renewed = await mediaSessionFor(target, slot, signIn);
    if (slot && renewed?.accessToken === session.accessToken) {
      await renewSession(slot, signIn, session.accessToken);
      renewed = await mediaSessionFor(target, slot, signIn);
    }
    if (!renewed || renewed.accessToken === session.accessToken) return unstored(response);
    const retried = await fetchMedia(target, fetchConfig(renewed.accessToken, signal));
    return (await stillOwned()) ? unstored(retried) : notFound();
  };
  event.respondWith(
    answer().then((response) => passivePicture(response, event.request.destination))
  );
});

self.addEventListener('activate', (event: ExtendableEvent) => {
  event.waitUntil(self.clients.claim());
});

type LeftNotice = { title: string; options: NotificationOptions };

// A page loaded past the worker (a hard reload) is not controlled by it, and
// its media requests would go out without a token. It asks to be taken over.
//
// It also asks whether this worker shows notifications, before it relies on
// that, and leaves those on the screen to it when it closes.
self.addEventListener('message', (event: ExtendableMessageEvent) => {
  const { type, notices } = (event.data ?? {}) as { type?: string; notices?: LeftNotice[] };
  if (type === 'claim') event.waitUntil(self.clients.claim());
  if (type === 'knowsNotices') event.ports[0]?.postMessage(true);
  if (type === 'showNotices') {
    event.waitUntil(
      Promise.all(
        (notices ?? []).map(({ title, options }) =>
          self.registration.showNotification(title, options).catch(() => undefined)
        )
      )
    );
  }
});

self.addEventListener('notificationclick', (event: NotificationEvent) => {
  event.notification.close();
  const opens = noticeOpens(event.notification.data);
  if (!opens) return;
  const open = async () => {
    const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    await openNotice(
      opens,
      pages.filter(({ frameType }) => frameType !== 'nested'),
      () => self.clients.openWindow(addressForNotice(self.registration.scope, opens))
    );
  };
  event.waitUntil(open());
});
