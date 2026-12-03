import type { AccountPhase } from '../../../backend/protocol.gen';

/**
 * Hands the app's stored choice to index or not to every account that is
 * running and has not had it from this page. An account indexes nothing
 * until it has a choice; one it made already is kept (`onlyIfUnset`).
 * `handed` remembers the accounts across calls: an account that stopped is
 * forgotten, so that it has the choice again when it is back, and one that
 * could not take it is tried again on the next call.
 */
export const handStoredChoice = (
  accounts: ReadonlyArray<{ account: string; phase: AccountPhase }>,
  handed: Set<string>,
  send: (account: string) => Promise<unknown>,
  failed: () => void
): void => {
  const ready = new Set(accounts.filter((a) => a.phase === 'ready').map((a) => a.account));
  handed.forEach((account) => {
    if (!ready.has(account)) handed.delete(account);
  });
  ready.forEach((account) => {
    if (handed.has(account)) return;
    handed.add(account);
    send(account).catch(() => {
      handed.delete(account);
      failed();
    });
  });
};
