const lastActivePathKey = (account: string): string => `last_active_path:${account}`;

export const setLastActivePath = (account: string, path: string): void => {
  localStorage.setItem(lastActivePathKey(account), path);
};
export const getLastActivePath = (account: string): string | undefined =>
  localStorage.getItem(lastActivePathKey(account)) ?? undefined;
export const deleteLastActivePath = (account: string): void => {
  localStorage.removeItem(lastActivePathKey(account));
};
