import type { AppBackend } from '../../../state/backend';

let pending: Promise<string> | undefined;
/** The account `pending` resolved to, once it did. */
let pendingKey: string | undefined;

/**
 * Whether a login can run on `account`: a blank login, not one whose
 * earlier sign-in is still being deleted, which refuses every login until
 * it is gone.
 */
export const usableForLogin = (backend: AppBackend, account: string): boolean => {
  const summary = backend.accounts.get(account);
  return summary !== undefined && summary.phase === 'pending' && !summary.cleaning;
};

/**
 * The pending account that logins run on. One is enough at a time: a login
 * that was started and abandoned is picked up again instead of piling up.
 * Asked again whenever the one held is no longer a blank login (another tab
 * signed in on it, or a sign-in on it failed and is being cleaned up).
 */
export const pendingAccount = (backend: AppBackend): Promise<string> => {
  if (pending && pendingKey !== undefined && !usableForLogin(backend, pendingKey)) {
    pending = undefined;
    pendingKey = undefined;
  }
  if (!pending) {
    const existing = backend.accounts
      .all()
      .find((account) => usableForLogin(backend, account.account));
    const asked: Promise<string> = existing
      ? Promise.resolve(existing.account)
      : backend.client.request('accounts.beginLogin', {}).then((result) => result.account);
    pending = asked;
    asked.then(
      (account) => {
        if (pending === asked) pendingKey = account;
      },
      () => {
        if (pending === asked) pending = undefined;
      }
    );
  }
  return pending;
};

/** The pending account was used up (a login or a registration signed in on it): the next login needs another. */
export const pendingAccountUsed = () => {
  pending = undefined;
  pendingKey = undefined;
};
