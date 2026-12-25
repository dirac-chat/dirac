import type { AppBackend } from '../../../state/backend';
import { LISTING_PATIENCE_MS, isCanceled, isClaimed, pageSlot } from '../addAccountAttempt';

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
 * signed in on it, or a sign-in on it failed and is being cleaned up), or a
 * sign-in is on its way there.
 */
export const pendingAccount = (backend: AppBackend): Promise<string> => {
  if (
    pending &&
    pendingKey !== undefined &&
    (!usableForLogin(backend, pendingKey) || isClaimed(pendingKey) || isCanceled(pendingKey))
  ) {
    pending = undefined;
    pendingKey = undefined;
  }
  if (!pending) {
    const asked = pageSlot(backend);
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

/** The slot of a blank login's account key (`pending:<slot>`). */
const pendingSlot = (account: string): string | undefined =>
  account.startsWith('pending:') ? account.slice('pending:'.length) : undefined;

/**
 * Waits until the account list says what became of the blank login `account`:
 * that a login can run on it, who signed in there, or that it is gone. A
 * login just begun is listed a moment after the backend answered with it
 * (`ms` at most), and at first as one whose stored session is still looked
 * for (`restoring`), for as long as that takes: a password manager can be
 * faster than either.
 */
export const untilListed = (
  backend: AppBackend,
  account: string,
  ms = LISTING_PATIENCE_MS
): Promise<void> =>
  new Promise((resolve) => {
    const slot = pendingSlot(account);
    let seen = false;
    let over: ReturnType<typeof setTimeout> | undefined;
    let stop = (): void => undefined;
    /** Whether there is nothing more to wait for. */
    const settled = (): boolean => {
      const entry = backend.accounts
        .all()
        .find((one) => one.account === account || one.slot === slot);
      if (!entry) return seen;
      if (entry.account !== account || entry.phase !== 'restoring') return true;
      seen = true;
      clearTimeout(over);
      return false;
    };
    if (settled()) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(over);
      stop();
      resolve();
    };
    if (!seen) over = setTimeout(done, ms);
    stop = backend.accounts.subscribe(() => {
      if (settled()) done();
    });
  });

/**
 * Whether a single sign-on that came back was started for a login that
 * ended meanwhile (another tab signed in on its slot, or it is being
 * cleaned up): its token then logs in nowhere. False when no login was
 * named, and for one whose slot is no longer listed at all: the backend
 * forgets a blank login when it starts again, as it does while the browser
 * is away at the provider, and the token then logs in on a blank login of
 * its own (`attemptToUse`).
 */
export const ssoAttemptExpired = (backend: AppBackend, attempt: string | undefined): boolean => {
  if (attempt === undefined || usableForLogin(backend, attempt)) return false;
  const slot = pendingSlot(attempt);
  return (
    backend.accounts.get(attempt) !== undefined ||
    (slot !== undefined && backend.accounts.all().some((summary) => summary.slot === slot))
  );
};

/**
 * The login a token that came back logs in on: the one the sign-on was
 * started for while it is still a blank login, otherwise none (a blank
 * login of its own is taken), as long as `ssoAttemptExpired` is false.
 */
export const attemptToUse = (
  backend: AppBackend,
  attempt: string | undefined
): string | undefined =>
  attempt !== undefined && usableForLogin(backend, attempt) ? attempt : undefined;
