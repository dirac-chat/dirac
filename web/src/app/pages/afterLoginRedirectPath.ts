const AFTER_LOGIN_REDIRECT_PATH_KEY = 'after_login_redirect_url';

export const setAfterLoginRedirectPath = (url: string): void => {
  sessionStorage.setItem(AFTER_LOGIN_REDIRECT_PATH_KEY, url);
};
export const getAfterLoginRedirectPath = (): string | undefined => {
  const url = sessionStorage.getItem(AFTER_LOGIN_REDIRECT_PATH_KEY);
  return url ?? undefined;
};
export const deleteAfterLoginRedirectPath = (): void => {
  sessionStorage.removeItem(AFTER_LOGIN_REDIRECT_PATH_KEY);
};
