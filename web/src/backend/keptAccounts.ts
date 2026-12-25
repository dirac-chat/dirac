import type { AccountSummary } from './protocol.gen';

/**
 * A backend that starts over beside a page that runs (a newer build in
 * another tab took it over, a server restarted) lists its accounts before
 * they have started again: as `restoring`, at first without the sign-in and
 * the device each holds. Nothing ended, and nobody asked for it: until the
 * account says how its start went, the page goes on with the account as it
 * was. Shown as listed, the whole client would go blank and be made anew,
 * with what was being typed in it; what the page asks of the account
 * meanwhile waits in the backend.
 *
 * So does the worker of one account that the browser ended, or that broke:
 * the new one starts the account while the list goes on. `startsAnew` tells
 * it, by the account's slot, from a start the user asked for.
 */
export const keepAccounts = (startsAnew: (slot: string) => boolean = () => false) => {
  /** The rows kept, which later reports of the same start are kept for too. */
  const kept = new WeakSet<AccountSummary>();

  /** `opening`: the row is of a snapshot that replaces what was held. */
  return (
    held: AccountSummary | undefined,
    incoming: AccountSummary,
    opening: boolean
  ): AccountSummary => {
    // Only a start of the backend's own: a clear of the cache or a takeover
    // is reported while the stream runs, and covers the client.
    if (!held || held.phase !== 'ready') return incoming;
    if (incoming.phase !== 'restoring' || incoming.slot !== held.slot) return incoming;
    if (!opening && !kept.has(held) && !startsAnew(held.slot)) return incoming;
    if (incoming.signIn !== undefined && incoming.signIn !== held.signIn) return incoming;
    if (incoming.cleaning || incoming.attention) return incoming;
    const { label, order, deletion } = incoming;
    const row = { ...held, label, order, deletion };
    kept.add(row);
    return row;
  };
};
