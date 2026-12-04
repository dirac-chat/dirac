import type { AccountSummary } from '../../backend/protocol.gen';

/** A sign-in that ended: the account key it showed under, on its slot. */
export type EndedSignIn = { account: string; slot: string };

export type SignInsChange = {
  /**
   * Sign-ins gone from the account list since the last change: signed out,
   * removed, or replaced on their slot. An account key that another slot
   * lists now is left out.
   */
  ended: EndedSignIn[];
  /** The account keys of every sign-in the list holds now. */
  listed: ReadonlySet<string>;
  /** The first look at the list since the app started. */
  initial: boolean;
};

const listeners = new Set<(change: SignInsChange) => void>();
let listed: ReadonlySet<string> | undefined;

/**
 * Calls `listener` whenever sign-ins end, in every tab and window, whichever
 * of them ended them: what the page keeps for a sign-in (streams, caches,
 * messages written down to send) goes with it. A listener added after the
 * first look hears at once what is listed, as an initial change.
 */
export const onSignInsChanged = (listener: (change: SignInsChange) => void): (() => void) => {
  listeners.add(listener);
  if (listed) listener({ ended: [], listed, initial: true });
  return () => {
    listeners.delete(listener);
  };
};

/**
 * Watches the account list for sign-ins that end (see `onSignInsChanged`).
 * `accounts` is read again each time `subscribe` calls back.
 */
export const watchSignIns = (
  accounts: () => readonly AccountSummary[],
  subscribe: (listener: () => void) => () => void
): (() => void) => {
  // The account key of each slot with a sign-in.
  let known: Map<string, string> | undefined;
  const check = () => {
    const now = new Map<string, string>();
    accounts().forEach((summary) => {
      if (summary.phase !== 'pending') now.set(summary.slot, summary.account);
    });
    const keys = new Set(now.values());
    const ended: EndedSignIn[] = [];
    known?.forEach((account, slot) => {
      if (now.get(slot) !== account && !keys.has(account)) ended.push({ account, slot });
    });
    const initial = known === undefined;
    known = now;
    listed = keys;
    if (!initial && ended.length === 0) return;
    const change = { ended, listed: keys, initial };
    listeners.forEach((listener) => listener(change));
  };
  check();
  return subscribe(check);
};
