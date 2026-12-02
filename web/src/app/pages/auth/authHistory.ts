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
 * Leaves the sign-in flow for the app: goes back to the first sign-in page
 * of the run, if the current one is not it, and then has `open` replace it
 * with the app's page.
 */
export const leaveAuthHistory = (open: () => void): void => {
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
