import type { HashRouterConfig } from '../../hooks/useClientConfig';
import { SsoDeparture, ssoDeparture } from './authHistory';

/**
 * A login token the homeserver sent the browser back with. It is taken out
 * of the address as the app starts, before the router, the signed-in pages
 * or anything that keeps addresses (history entries, saved places) sees it,
 * and kept here in memory: for the sign-in page, and only when it comes back
 * for the single sign-on this tab left that page for. Add Account signs on
 * in a window of its own and never takes a token from the app's address.
 */
type SsoReturn = SsoDeparture & { token: string };

let returned: SsoReturn | undefined;
let refused = false;

const TOKEN = 'loginToken';
const ATTEMPT = 'ssoAttempt';

const splitAt = (text: string, mark: string): [string, string] => {
  const at = text.indexOf(mark);
  return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)];
};

export const captureSsoReturn = (hashRouter?: HashRouterConfig): void => {
  const url = new URL(window.location.href);
  const outer = url.searchParams;
  const [routePath, routeQuery = ''] = hashRouter?.enabled
    ? splitAt(url.hash.slice(1), '?')
    : [url.pathname, url.search.slice(1)];
  const inner = hashRouter?.enabled ? new URLSearchParams(routeQuery) : outer;
  const token = outer.get(TOKEN) ?? inner.get(TOKEN);
  if (!token) return;
  const attempt = inner.get(ATTEMPT) ?? outer.get(ATTEMPT) ?? undefined;
  const forAddAccount = inner.has('addAccount');
  [outer, inner].forEach((params) => {
    params.delete(TOKEN);
    params.delete(ATTEMPT);
  });
  if (hashRouter?.enabled) {
    const query = inner.toString();
    url.hash = `${routePath}${query ? `?${query}` : ''}`;
  }
  window.history.replaceState(window.history.state, '', url.toString());
  const departure = ssoDeparture();
  if (!forAddAccount && departure && attempt === departure.attempt) {
    returned = { ...departure, token };
  } else {
    refused = true;
  }
};

/** The token the sign-in page may redeem, if one came back for it. */
export const peekSsoReturn = (): SsoReturn | undefined => returned;

/** Whether a token came back that no sign-on of this tab was waiting for. */
export const peekSsoRefusal = (): boolean => refused;

/** The token, or the refusal, was shown to the user: neither is again. */
export const consumeSsoReturn = (): void => {
  returned = undefined;
  refused = false;
};
