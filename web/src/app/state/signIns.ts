import type { AccountSummary } from '../../backend/protocol.gen';

/**
 * A sign-in that ended: the account key it showed under, on its slot, and
 * the backend's ID of it (none for a slot from before sign-ins had one).
 */
export type EndedSignIn = { account: string; slot: string; signIn?: string };

export type SignInsChange = {
  /**
   * Sign-ins gone from the account list since the last change: signed out,
   * removed, or replaced on their slot, also by a sign-in of the same user.
   */
  ended: EndedSignIn[];
  /** The account keys of every sign-in the list holds now. */
  listed: ReadonlySet<string>;
  /** The IDs of every sign-in the list holds now. */
  listedSignIns: ReadonlySet<string>;
  /** The first look at the list since the app started. */
  initial: boolean;
};

const listeners = new Set<(change: SignInsChange) => void>();
let last: SignInsChange | undefined;
/** Sign-ins this view saw end: what it keeps of them is never written again. */
const retired = new Set<string>();

/** Whether the sign-in `signIn` ended, as this view saw (see `retireSignIn`). */
export const isSignInRetired = (signIn: string | undefined): boolean =>
  signIn !== undefined && retired.has(signIn);

/**
 * Takes a sign-in as ended in this view before the account list says so:
 * the view is signing it out, and nothing of it is to be kept from now.
 */
export const retireSignIn = (signIn: string | undefined): void => {
  if (signIn !== undefined) retired.add(signIn);
};

/**
 * Calls `listener` whenever sign-ins end, in every tab and window, whichever
 * of them ended them: what the page keeps for a sign-in (streams, caches,
 * messages written down to send) goes with it. A listener added after the
 * first look hears at once what is listed, as an initial change.
 */
export const onSignInsChanged = (listener: (change: SignInsChange) => void): (() => void) => {
  listeners.add(listener);
  if (last) listener({ ...last, ended: [], initial: true });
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
  // The sign-in on each slot.
  let known: Map<string, EndedSignIn> | undefined;
  const check = () => {
    const now = new Map<string, EndedSignIn>();
    accounts().forEach((summary) => {
      if (summary.phase !== 'pending') {
        const entry: EndedSignIn = { account: summary.account, slot: summary.slot };
        if (summary.signIn) entry.signIn = summary.signIn;
        now.set(summary.slot, entry);
      }
    });
    const ended: EndedSignIn[] = [];
    known?.forEach((was, slot) => {
      const is = now.get(slot);
      // The same sign-in, still listed; a sign-in that ended is never
      // listed again, whatever user signs in next.
      if (is && is.account === was.account && is.signIn === was.signIn) return;
      ended.push(was);
    });
    ended.forEach(({ signIn }) => retireSignIn(signIn));
    const initial = known === undefined;
    known = now;
    const listed = new Set(Array.from(now.values(), (signIn) => signIn.account));
    const listedSignIns = new Set(
      Array.from(now.values(), ({ signIn }) => signIn).filter((s): s is string => !!s)
    );
    last = { ended: [], listed, listedSignIns, initial: true };
    if (!initial && ended.length === 0) return;
    const change = { ended, listed, listedSignIns, initial };
    listeners.forEach((listener) => listener(change));
  };
  check();
  return subscribe(check);
};
