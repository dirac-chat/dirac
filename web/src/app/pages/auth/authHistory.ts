import { NavigationType } from 'react-router-dom';

/**
 * The sign-in pages in the browser history.
 *
 * Every page of the sign-in flow (login, registration, password reset, and
 * each homeserver picked on them) is an entry of the history. Once the
 * account is signed in, those entries must go: Back on the first page of the
 * app would otherwise land on one of them, whose route sends a signed-in user
 * straight back to the app, and Android's Back button could never leave the
 * app. Each entry is marked with how many sign-in pages lead up to it in a
 * row, so that signing in can go back to the first of them and put the app
 * in its place.
 */
const AUTH_DEPTH = '__diracAuthDepth';

type AuthHistoryState = Record<string, unknown> & { [AUTH_DEPTH]?: number };

const currentState = (): AuthHistoryState => {
  const { state } = window.history;
  return state && typeof state === 'object' ? (state as AuthHistoryState) : {};
};

/** The depth of the sign-in page shown last; 0 outside the sign-in flow. */
let shownDepth = 0;

/**
 * Marks the history entry of the sign-in page now shown. `type` is how the
 * router got there: a page reached by Back or Forward keeps the mark it got
 * when it was first shown, a replace takes the place of the page before, and
 * anything else adds a page to the run. That includes an address changed
 * outside the router, such as one typed into the address bar, which the
 * router reports as a pop onto an entry without a mark.
 */
export const markAuthEntry = (type: NavigationType): void => {
  const state = currentState();
  const marked = state[AUTH_DEPTH];
  let depth: number;
  if (typeof marked === 'number' && marked > 0) depth = marked;
  else if (shownDepth === 0) depth = 1;
  else if (type === NavigationType.Replace) depth = shownDepth;
  else depth = shownDepth + 1;
  shownDepth = depth;
  if (marked !== depth) {
    window.history.replaceState({ ...state, [AUTH_DEPTH]: depth }, '');
  }
};

/** The sign-in flow was left: the next sign-in page starts a new run. */
export const leaveAuthFlow = (): void => {
  shownDepth = 0;
};

/** How many sign-in pages lead up to the current history entry, itself included. */
export const authEntryDepth = (): number => {
  const marked = currentState()[AUTH_DEPTH];
  return typeof marked === 'number' && marked > 0 ? marked : 0;
};

/**
 * Single sign-on in a browser tab leaves the app for the homeserver's pages
 * and comes back in a new document, at the end of the history, with the
 * sign-in run that led there further back. Where it stood is noted on the
 * way out.
 */
const SSO_DEPARTURE = 'dirac.ssoDeparture';

type SsoDeparture = { length: number; depth: number };

/** Notes where the sign-in run stands, as the tab leaves for single sign-on. */
export const noteSsoDeparture = (): void => {
  const departure: SsoDeparture = {
    length: window.history.length,
    depth: Math.max(authEntryDepth(), 1),
  };
  try {
    window.sessionStorage.setItem(SSO_DEPARTURE, JSON.stringify(departure));
  } catch {
    // Without storage, Back after signing in may come by the sign-in pages.
  }
};

const takeSsoDeparture = (): unknown => {
  try {
    const noted = window.sessionStorage.getItem(SSO_DEPARTURE);
    window.sessionStorage.removeItem(SSO_DEPARTURE);
    return noted ? JSON.parse(noted) : undefined;
  } catch {
    return undefined;
  }
};

/**
 * How far back the first sign-in page of the run is, for a tab that came
 * back from single sign-on to the end of a history of `length` entries;
 * 0 when it did not. The tab left from the last entry, which held the
 * run's last page; the homeserver's pages and the page it came back to
 * followed it. A tab that came back by Back has gone no further: what was
 * noted is stale then.
 */
export const ssoReturnDistance = (departure: unknown, length: number): number => {
  if (!departure || typeof departure !== 'object') return 0;
  const { length: left, depth } = departure as Partial<SsoDeparture>;
  if (typeof left !== 'number' || typeof depth !== 'number' || depth < 1) return 0;
  if (length <= left) return 0;
  return length - left + depth - 1;
};

/**
 * Leaves the sign-in flow for the app: goes back to the first sign-in page
 * of the run, if the current one is not it, and then has `open` replace it
 * with the app's page. After single sign-on in a browser tab, that page is
 * in an earlier document: loaded again there, it finds the account signed
 * in and leads on to the app in its own place.
 */
export const leaveAuthHistory = (open: () => void): void => {
  const across = ssoReturnDistance(takeSsoDeparture(), window.history.length);
  if (across > 0) {
    leaveAuthFlow();
    window.history.go(-across);
    return;
  }
  const extra = authEntryDepth() - 1;
  leaveAuthFlow();
  if (extra <= 0) {
    open();
    return;
  }
  window.addEventListener(
    'popstate',
    () => {
      // The router handles the same event first.
      window.setTimeout(open, 0);
    },
    { once: true }
  );
  window.history.go(-extra);
};
