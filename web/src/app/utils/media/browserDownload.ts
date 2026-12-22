import { SERVER_BASE } from '../../../backend/serverHost';

/** The pauses before a refused download is asked for again; the last repeats. */
const PAUSES_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
/** How long a download goes on asking a homeserver that refuses for a moment. */
const REFUSED_PATIENCE_MS = 60_000;
/** The same for a homeserver whose answer the browser does not give the page. */
const UNREAD_PATIENCE_MS = 15_000;

/**
 * Whether a refusal is about the moment and not about the file: a rate
 * limit, or a proxy whose homeserver is overloaded, restarting or slow
 * (`refused_for_now` in the backend).
 */
const refusedForNow = (status: number): boolean =>
  status === 408 ||
  status === 429 ||
  (status >= 502 && status <= 504) ||
  (status >= 520 && status <= 524);

const pauseFor = (ms: number, signal?: AbortSignal | null): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });

/**
 * `fetch` for a download the user asked for: a refusal that is only for the
 * moment is asked again for a while, since a download is one press of a
 * button and nothing else would ask again. The backend does the same where
 * it downloads (`through_a_refusal` in `backend/core/src/account/download.rs`).
 * A proxy's refusal often lacks the header a page needs to read it, so with
 * `ofHomeserver` a failed connection is asked again too, for less long.
 */
export const fetchThroughRefusal = async (
  src: string,
  init: RequestInit = {},
  {
    ofHomeserver = false,
    fetchImpl = fetch,
    pause = pauseFor,
  }: {
    ofHomeserver?: boolean;
    fetchImpl?: (src: string, init?: RequestInit) => Promise<Response>;
    pause?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  } = {}
): Promise<Response> => {
  let waited = 0;
  for (let tries = 0; ; tries += 1) {
    let response: Response | undefined;
    let failure: unknown;
    try {
      // eslint-disable-next-line no-await-in-loop
      response = await fetchImpl(src, init);
      if (!refusedForNow(response.status)) return response;
    } catch (error) {
      if (!ofHomeserver || init.signal?.aborted || !(error instanceof TypeError)) throw error;
      failure = error;
    }
    const stated = Number(response?.headers.get('Retry-After')) * 1000 || 0;
    const wait = Math.max(PAUSES_MS[Math.min(tries, PAUSES_MS.length - 1)], stated);
    if (waited + wait > (response ? REFUSED_PATIENCE_MS : UNREAD_PATIENCE_MS)) {
      if (response) return response;
      throw failure;
    }
    // eslint-disable-next-line no-await-in-loop
    await pause(wait, init.signal);
    if (init.signal?.aborted) throw new DOMException('The download was canceled', 'AbortError');
    waited += wait;
  }
};

/** The address at which the program that served this page saves a linked picture. */
export const servedLinkedSrc = (url: string): string => {
  const address = new URL(`${SERVER_BASE}/linked`, window.location.origin);
  address.searchParams.set('url', url);
  return address.href;
};

const newKey = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');

/**
 * Has the program that served this page start the download at `src`, and
 * answers the address the browser then takes it from under a name, with the
 * picture's type where it is only known now. Rejects with the reason when it
 * cannot be had (`prepare` in `backend/host-server/src/media.rs`).
 */
export const prepareServedDownload = async (
  src: string,
  signal: AbortSignal
): Promise<{ type?: string; addressFor: (name: string) => string }> => {
  const key = newKey();
  const prepare = new URL(src);
  prepare.searchParams.set('download', 'file');
  prepare.searchParams.set('prepare', key);
  const answer = await fetch(prepare.href, { signal, cache: 'no-store' });
  if (!answer.ok) {
    throw new Error((await answer.text()).trim() || `Media download failed: ${answer.status}`);
  }
  return {
    type: answer.headers.get('Dirac-Type') ?? undefined,
    addressFor: (name) => {
      const address = new URL(src);
      address.searchParams.set('download', name);
      address.searchParams.set('prepared', key);
      return address.href;
    },
  };
};
