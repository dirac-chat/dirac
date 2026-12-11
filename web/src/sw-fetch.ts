/**
 * Media requests of the service worker, sent again while the homeserver
 * cannot answer them now (too many requests, a gateway between it and the
 * homeserver, a connection cut): the picture appears once it can, without
 * the user asking.
 *
 * A homeserver that cannot answer one request usually cannot answer the
 * others either, and a timeline asks for many pictures at once. One request
 * asks again for all of them to the same homeserver; the others wait for
 * its outcome and go again, once, only when the homeserver answered it. A
 * request the page gave up on is neither sent again nor waited for.
 */

/** The waits before the request that asks again for a homeserver is sent again. */
export const RETRY_WAITS_MS = [1_000, 3_000];
/** The longest wait a homeserver that asks for one (`Retry-After`) gets. */
export const RETRY_AFTER_MOST_MS = 5_000;

export type MediaFetch = (target: string, init: RequestInit) => Promise<Response>;

const answeredLater = (status: number) =>
  status === 429 || status === 502 || status === 503 || status === 504;

/** One send: its answer, or why none came. */
type Sent = { response: Response } | { error: unknown };

const isAbort = (error: unknown): boolean =>
  error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');

const again = (sent: Sent): boolean =>
  'error' in sent ? !isAbort(sent.error) : answeredLater(sent.response.status);

const outcome = (sent: Sent): Response => {
  if ('error' in sent) throw sent.error;
  return sent.response;
};

const waitFor = (sent: Sent, attempt: number): number => {
  if ('response' in sent && sent.response.status === 429) {
    const asked = Number(sent.response.headers.get('Retry-After'));
    if (Number.isFinite(asked) && asked > 0) return Math.min(asked * 1000, RETRY_AFTER_MOST_MS);
  }
  return RETRY_WAITS_MS[attempt];
};

/** Waits `ms`, or less when `signal` gives up first. */
const pause = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });

/**
 * Makes the service worker's media fetch: `send` is `fetch`. Per homeserver,
 * the request asking again, and whether the others go again after it.
 */
export const makeMediaFetch = (send: MediaFetch): MediaFetch => {
  const asking = new Map<string, Promise<boolean>>();

  const sendOnce = async (target: string, init: RequestInit): Promise<Sent> => {
    try {
      return { response: await send(target, init) };
    } catch (error) {
      return { error };
    }
  };

  return async (target, init) => {
    const signal = init.signal ?? undefined;
    const first = await sendOnce(target, init);
    if (!again(first) || signal?.aborted) return outcome(first);
    const homeserver = new URL(target).origin;

    const other = asking.get(homeserver);
    if (other) {
      // Another request asks again: this one goes again, once, when the
      // homeserver answered that one.
      const goAgain = await other;
      if (!goAgain || signal?.aborted) return outcome(first);
      return outcome(await sendOnce(target, init));
    }

    let settle: (goAgain: boolean) => void = () => {};
    asking.set(
      homeserver,
      new Promise<boolean>((resolve) => {
        settle = resolve;
      })
    );
    let last = first;
    try {
      for (let attempt = 0; attempt < RETRY_WAITS_MS.length; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop
        await pause(waitFor(last, attempt), signal);
        if (signal?.aborted) break;
        // eslint-disable-next-line no-await-in-loop
        last = await sendOnce(target, init);
        if (!again(last)) break;
      }
    } finally {
      asking.delete(homeserver);
      // A request the page gave up on lets the others go again, once each.
      settle(!again(last) || !!signal?.aborted);
    }
    return outcome(last);
  };
};
