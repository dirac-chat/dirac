import type { ClientConfig } from '../hooks/useClientConfig';
import { trimTrailingSlash } from './common';

export type ClientConfigState =
  | { status: 'loading' }
  | { status: 'failed'; error: unknown }
  | { status: 'ready'; config: ClientConfig };

/** The pauses between tries, as those of index.html. The last one repeats. */
export const PAUSES_MS = [0, 1_000, 3_000, 10_000, 30_000];

const readConfig = async (url: string, options: RequestInit): Promise<ClientConfig> => {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(String(response.status));
  const config: unknown = await response.json();
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw new Error();
  return config;
};

/**
 * Asks for the configuration at `url` until it is there, and tells `hear` how
 * that goes. The first request may take as long as it needs. After one that
 * failed it asks again by itself, with pauses, and at once when the network is
 * back or the page is looked at again. A page that stays hidden makes no more
 * requests once it has been through the pauses.
 */
export const followConfigFile = (url: string, hear: (state: ClientConfigState) => void) => {
  const following = new AbortController();
  let request: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failed = false;
  let retries = 0;

  const mayAsk = () => !document.hidden || retries <= PAUSES_MS.length;

  const drop = () => {
    clearTimeout(timer);
    request?.abort();
    request = undefined;
  };
  const stop = () => {
    drop();
    following.abort();
  };

  const ask = () => {
    drop();
    const mine = new AbortController();
    request = mine;
    // A wrong answer the browser kept must not come back.
    const options: RequestInit = failed ? { cache: 'no-cache' } : {};
    readConfig(url, { ...options, signal: mine.signal }).then(
      (config) => {
        if (request !== mine) return;
        stop();
        hear({ status: 'ready', config });
      },
      (error: unknown) => {
        if (request !== mine) return;
        request = undefined;
        failed = true;
        const pause = PAUSES_MS[Math.min(retries, PAUSES_MS.length - 1)];
        retries += 1;
        timer = setTimeout(() => {
          if (mayAsk()) ask();
        }, pause);
        hear({ status: 'failed', error });
      }
    );
  };

  const online = () => {
    if (!failed) return;
    if (!document.hidden) retries = 0;
    if (mayAsk()) ask();
  };
  const seen = () => {
    if (failed && !request && !document.hidden) ask();
  };

  const { signal } = following;
  window.addEventListener('online', online, { signal });
  document.addEventListener('visibilitychange', seen, { signal });
  ask();

  return {
    /** At the user's word: what failed is no longer shown while it asks. */
    retry: () => {
      hear({ status: 'loading' });
      ask();
    },
    stop,
  };
};

/**
 * What the app goes on with when there is no file. The router keeps to the
 * kind of address the page has: with its place after a `#`, or in the path.
 * An address without a place gets the `#`: every host can load that again.
 */
export const configWithoutFile = (
  { hash, pathname }: Pick<Location, 'hash' | 'pathname'>,
  base: string
): ClientConfig => {
  const place = pathname.slice(trimTrailingSlash(base).length).replace(/^\/+|\/+$/g, '');
  const inPath = !hash.startsWith('#/') && place !== '' && place !== 'index.html';
  return { hashRouter: { enabled: !inPath } };
};
