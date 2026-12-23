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
const SSO_ATTEMPT = '__diracSsoAttempt';

type AuthHistoryState = Record<string, unknown> & { [AUTH_DEPTH]?: number; [SSO_ATTEMPT]?: string };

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

const SSO_DEPARTURE = 'dirac.ssoDeparture';
const SSO_COMPLETED = 'dirac.ssoCompleted';

const readSso = (key: string): string | null => {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
};

const writeSso = (key: string, value?: string): void => {
  try {
    if (value) window.sessionStorage.setItem(key, value);
    else window.sessionStorage.removeItem(key);
  } catch {
    // Sign-in still works without storing a departure.
  }
};

/** The single sign-on a tab left the sign-in page for: its ID, and the homeserver it is for. */
export type SsoDeparture = { attempt: string; server: string };

/** Marks the current auth entry and the callback that belongs to it. */
export const noteSsoDeparture = (attempt: string, server: string): void => {
  window.history.replaceState({ ...currentState(), [SSO_ATTEMPT]: attempt }, '');
  writeSso(SSO_DEPARTURE, JSON.stringify({ attempt, server }));
};

type CompletedSso = { attempt: string; path?: string };

const parsedSso = <T>(key: string): T | undefined => {
  const saved = readSso(key);
  if (!saved) return undefined;
  try {
    return JSON.parse(saved) as T;
  } catch {
    return undefined;
  }
};

const completedSso = (): CompletedSso | undefined => parsedSso(SSO_COMPLETED);

/** The single sign-on this tab left the sign-in page for, if it did. */
export const ssoDeparture = (): SsoDeparture | undefined => parsedSso(SSO_DEPARTURE);

export const finishSsoDeparture = (attempt?: string, path?: string): void => {
  if (attempt && attempt === ssoDeparture()?.attempt) {
    writeSso(SSO_COMPLETED, JSON.stringify({ attempt, path }));
  }
  writeSso(SSO_DEPARTURE);
};

/** Session teardown invalidates any callback or restored auth route. */
export const clearSsoHistory = (): void => {
  writeSso(SSO_DEPARTURE);
  writeSso(SSO_COMPLETED);
};

/**
 * Only the auth document a completed SSO attempt left needs revalidation. One
 * that is not completed is still awaited: Forward leads to the provider again.
 */
export const revalidateRestoredSso = (event: PageTransitionEvent): void => {
  const attempt = currentState()[SSO_ATTEMPT];
  if (!attempt) return;
  if (event.persisted && attempt === completedSso()?.attempt) window.location.reload();
};

/** The first app document may come back through the browser's history. */
export const takeSsoReturnPath = (): string | undefined => {
  const returned = completedSso();
  if (!returned || currentState()[SSO_ATTEMPT] !== returned.attempt) return undefined;
  writeSso(SSO_COMPLETED);
  return returned.path;
};

/**
 * Leaves the sign-in flow for the app, replacing the first entry in its
 * same-document run. A token callback starts in its own document. The
 * browser owns the provider's entries, so the callback replaces itself.
 */
export const leaveAuthHistory = (open: () => void): void => {
  const extra = authEntryDepth() - 1;
  leaveAuthFlow();
  if (extra <= 0) {
    open();
    return;
  }
  let fallback: number;
  const onPop = () => {
    window.clearTimeout(fallback);
    // The router handles the same event first.
    window.setTimeout(open, 0);
  };
  // A browser can evict the first auth entry without changing our depth.
  fallback = window.setTimeout(() => {
    window.removeEventListener('popstate', onPop);
    open();
  }, 500);
  window.addEventListener('popstate', onPop, { once: true });
  window.history.go(-extra);
};
