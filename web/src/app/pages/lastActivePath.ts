const LAST_ACTIVE_PATH_KEY = 'last_active_path';

export const setLastActivePath = (path: string): void => {
  localStorage.setItem(LAST_ACTIVE_PATH_KEY, path);
};
export const getLastActivePath = (): string | undefined => {
  const path = localStorage.getItem(LAST_ACTIVE_PATH_KEY);
  return path ?? undefined;
};
export const deleteLastActivePath = (): void => {
  localStorage.removeItem(LAST_ACTIVE_PATH_KEY);
};
