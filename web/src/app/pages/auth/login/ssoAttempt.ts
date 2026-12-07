const SSO_ATTEMPT = 'dirac-sso-attempt';

/**
 * Remembers, for this tab, the login a single sign-on in the browser was
 * started for: the token it comes back with logs in there or nowhere.
 */
export const rememberSsoAttempt = (account: string): void => {
  try {
    window.sessionStorage.setItem(SSO_ATTEMPT, account);
  } catch {
    /* Without storage the page's own login is used. */
  }
};

/** The login a single sign-on that came back was started for, once. */
export const takeSsoAttempt = (): string | undefined => {
  try {
    const account = window.sessionStorage.getItem(SSO_ATTEMPT) ?? undefined;
    window.sessionStorage.removeItem(SSO_ATTEMPT);
    return account;
  } catch {
    return undefined;
  }
};
