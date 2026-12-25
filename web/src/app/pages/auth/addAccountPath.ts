import type { ResumeLogin } from '../../../backend/protocol.gen';
import type { Location } from 'react-router-dom';

/**
 * Add Account is a dialog over the signed-in page the user is on, named in
 * that page's query: `addAccount` says which of its pages shows, and
 * `addAccountServer` the homeserver picked in it. Everything the sign-in
 * pages read from their own query (`username`, `email`, `token`, and
 * `loginToken` with `ssoAttempt` on the way back from single sign-on) goes
 * beside them.
 * Closing the dialog takes all of them out again.
 */
export const ADD_ACCOUNT_PARAM = 'addAccount';
export const ADD_ACCOUNT_SERVER_PARAM = 'addAccountServer';
const RECOVERY_SLOT = 'recoverySlot';
const RECOVERY_SIGN_IN = 'recoverySignIn';

export type AddAccountView = 'login' | 'register' | 'reset';

/** What a link fills in the forms of the sign-in pages with. */
const FILL_INS = ['username', 'email', 'token'];

/** What the sign-in pages read from the query, which the dialog owns too. */
const SIGN_IN_PARAMS = [...FILL_INS, 'loginToken', 'ssoAttempt'];

type PathParts = Pick<Location, 'pathname' | 'search' | 'hash'>;

const join = ({ pathname, hash }: PathParts, params: URLSearchParams): string => {
  const search = params.toString();
  return `${pathname}${search ? `?${search}` : ''}${hash}`;
};

/** The page of the dialog a query opens, if it opens one. */
export const addAccountView = (search: string | URLSearchParams): AddAccountView | undefined => {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search;
  const view = params.get(ADD_ACCOUNT_PARAM);
  if (view === null) return undefined;
  if (view === 'register' || view === 'reset') return view;
  // `1`, the value the rail's tile links with, and anything unknown.
  return 'login';
};

/** The homeserver picked in the dialog, as the query has it. */
export const addAccountServer = (search: string | URLSearchParams): string | undefined => {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search;
  return params.get(ADD_ACCOUNT_SERVER_PARAM) ?? undefined;
};

export const addAccountRecovery = (search: string): ResumeLogin | undefined => {
  const params = new URLSearchParams(search);
  const slot = params.get(RECOVERY_SLOT);
  if (!slot) return undefined;
  return { slot, signIn: params.get(RECOVERY_SIGN_IN) ?? undefined };
};

export const getRecoveryLoginPath = (location: PathParts, recovery: ResumeLogin): string => {
  const params = new URLSearchParams(location.search);
  params.set(RECOVERY_SLOT, recovery.slot);
  if (recovery.signIn !== undefined) params.set(RECOVERY_SIGN_IN, recovery.signIn);
  else params.delete(RECOVERY_SIGN_IN);
  return join(location, params);
};

/** Opens Add Account over the current client page. */
export const getAddAccountPath = (location: PathParts): string => {
  const params = new URLSearchParams(location.search);
  params.set(ADD_ACCOUNT_PARAM, '1');
  return join(location, params);
};

/**
 * A page of the dialog over the same client page, for `server`, with what
 * that page fills in. What another page of it had filled in is dropped.
 */
export const getAddAccountViewPath = (
  location: PathParts,
  view: AddAccountView,
  server: string,
  fill?: Record<string, string>
): string => {
  const params = new URLSearchParams(location.search);
  SIGN_IN_PARAMS.forEach((name) => params.delete(name));
  params.set(ADD_ACCOUNT_PARAM, view === 'login' ? '1' : view);
  params.set(ADD_ACCOUNT_SERVER_PARAM, server);
  Object.entries(fill ?? {}).forEach(([name, value]) => params.set(name, value));
  return join(location, params);
};

/** The same page of the dialog, for another homeserver, keeping everything else. */
export const withAddAccountServer = (location: PathParts, server: string): string => {
  const params = new URLSearchParams(location.search);
  params.set(ADD_ACCOUNT_SERVER_PARAM, server);
  return join(location, params);
};

/** The same where the query names a homeserver that is not taken: what it fills in was for that one. */
export const withOtherAddAccountServer = (location: PathParts, server: string): string => {
  const params = new URLSearchParams(location.search);
  FILL_INS.forEach((name) => params.delete(name));
  return withAddAccountServer({ ...location, search: params.toString() }, server);
};

/** Whether the query fills in a form of the dialog. */
export const fillsIn = (search: string): boolean => {
  const params = new URLSearchParams(search);
  return FILL_INS.some((name) => params.has(name));
};

/** The client page under the dialog, without anything of the dialog. */
export const withoutAddAccount = (location: PathParts): string => {
  const params = new URLSearchParams(location.search);
  [
    ADD_ACCOUNT_PARAM,
    ADD_ACCOUNT_SERVER_PARAM,
    RECOVERY_SLOT,
    RECOVERY_SIGN_IN,
    ...SIGN_IN_PARAMS,
  ].forEach((name) => params.delete(name));
  return join(location, params);
};

/** A query without anything of the dialog. */
export const searchWithoutAddAccount = (search: string): string => {
  if (addAccountView(search) === undefined) return search;
  const params = new URLSearchParams(search);
  [
    ADD_ACCOUNT_PARAM,
    ADD_ACCOUNT_SERVER_PARAM,
    RECOVERY_SLOT,
    RECOVERY_SIGN_IN,
    ...SIGN_IN_PARAMS,
  ].forEach((name) => params.delete(name));
  const rest = params.toString();
  return rest ? `?${rest}` : '';
};

/** `withoutAddAccount` for a path kept as text, such as one to open after login. */
export const pathWithoutAddAccount = (path: string): string => {
  const hashAt = path.indexOf('#');
  const beforeHash = hashAt < 0 ? path : path.slice(0, hashAt);
  const hash = hashAt < 0 ? '' : path.slice(hashAt);
  const searchAt = beforeHash.indexOf('?');
  if (searchAt < 0) return path;
  const pathname = beforeHash.slice(0, searchAt);
  const search = beforeHash.slice(searchAt);
  if (addAccountView(search) === undefined) return path;
  return withoutAddAccount({ pathname, search, hash });
};

/**
 * Adds query parameters to a path of the router, which may have a query and
 * an anchor already: the parameters go into its query, before the anchor.
 * The origin (and the hash router's prefix) are added to the result after.
 */
export const withMoreSearchParams = (path: string, more: Record<string, string>): string => {
  const params = new URLSearchParams(more).toString();
  if (!params) return path;
  const anchorAt = path.indexOf('#');
  const beforeAnchor = anchorAt < 0 ? path : path.slice(0, anchorAt);
  const anchor = anchorAt < 0 ? '' : path.slice(anchorAt);
  return `${beforeAnchor}${beforeAnchor.includes('?') ? '&' : '?'}${params}${anchor}`;
};
