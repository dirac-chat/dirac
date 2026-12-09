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
  /**
   * The sign-in each listed account key runs, where known: a slot shows
   * its account before it has read which sign-in it holds.
   */
  signInOf: ReadonlyMap<string, string | undefined>;
  /** The first look at the list since the app started. */
  initial: boolean;
  /** A listed slot's sign-in became known since the last change. */
  learned: boolean;
};

export type SignInRecovery = {
  account: string;
  signIn: string;
  deviceId: string;
  previous: readonly string[];
};

const recoveryListeners = new Set<(recovery: SignInRecovery) => void>();

export const onSignInRecovered = (listener: (recovery: SignInRecovery) => void): void => {
  recoveryListeners.add(listener);
};

const listeners = new Set<(change: SignInsChange) => void>();
let last: SignInsChange | undefined;
/** Sign-ins this view saw end: what it keeps of them is never written again. */
const retired = new Set<string>();

/*
 * The sign-ins that ended on this device, in the storage every tab shares,
 * with when each ended: a tab that still holds something of one, and has
 * not heard yet that it ended, reads here before it writes it down.
 */
const ENDED_KEY = 'dirac.endedSignIns.v1';
/** How long an ended sign-in is remembered; every tab hears of it long before. */
const ENDED_KEPT_MS = 30 * 24 * 60 * 60 * 1000;
/** The most ended sign-ins remembered; the oldest go first. */
const ENDED_LIMIT = 500;

type Ended = Record<string, number>;

const readEnded = (): Ended => {
  const ended: Ended = {};
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(ENDED_KEY) ?? '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      Object.entries(parsed).forEach(([signIn, at]) => {
        if (typeof at === 'number' && Number.isFinite(at)) ended[signIn] = at;
      });
    }
  } catch {
    // Unreadable or unavailable: what this view saw still holds.
  }
  return ended;
};

/** The ended sign-ins as this view last read them, for checks made often. */
let endedSeen: Ended = readEnded();
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (event) => {
    if (event.key === ENDED_KEY || event.key === null) endedSeen = readEnded();
  });
}

const writeEnded = (add: string[]): void => {
  const now = Date.now();
  const ended = readEnded();
  add.forEach((signIn) => {
    ended[signIn] = ended[signIn] ?? now;
  });
  retired.forEach((signIn) => {
    ended[signIn] = ended[signIn] ?? now;
  });
  const kept = Object.entries(ended)
    .filter(([, at]) => now - at < ENDED_KEPT_MS)
    .sort((a, b) => a[1] - b[1])
    .slice(-ENDED_LIMIT);
  endedSeen = Object.fromEntries(kept);
  try {
    localStorage.setItem(ENDED_KEY, JSON.stringify(endedSeen));
  } catch {
    // Storage full or unavailable: each tab still drops what it keeps of
    // the sign-in when it hears that it ended.
  }
};

/** Whether the sign-in `signIn` ended, as this view saw or any tab recorded. */
export const isSignInRetired = (signIn: string | undefined): boolean =>
  signIn !== undefined && (retired.has(signIn) || signIn in endedSeen);

/**
 * Whether the sign-in `signIn` ended, read from the storage every tab shares
 * at this moment: for a check before something of it is written down.
 */
export const signInEndedOnDevice = (signIn: string | undefined): boolean => {
  if (signIn === undefined) return false;
  if (retired.has(signIn)) return true;
  endedSeen = readEnded();
  return signIn in endedSeen;
};

/**
 * Takes a sign-in as ended in this view before the account list says so:
 * the view is signing it out, and nothing of it is to be kept from now. It
 * is recorded for every tab of the page.
 */
export const retireSignIn = (signIn: string | undefined): void => {
  if (signIn === undefined) return;
  retired.add(signIn);
  writeEnded([signIn]);
};

/**
 * Writes the ended sign-ins down again, after something cleared the
 * storage (the last account's removal), so that no tab writes back what it
 * kept of one.
 */
export const keepEndedSignIns = (): void => writeEnded([]);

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
 * Calls `listener` with every sign-in the account list holds, whenever that
 * is known for each listed account (at the first look, and when a sign-in
 * ends or becomes known): what the page stored for any other sign-in is
 * left over, as from one that ended while no page was open to see it.
 */
export const onListedSignIns = (listener: (signIns: ReadonlySet<string>) => void): (() => void) =>
  onSignInsChanged(({ signInOf }) => {
    const signIns = [...signInOf.values()];
    if (signIns.some((signIn) => signIn === undefined)) return;
    listener(new Set(signIns as string[]));
  });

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
  const recovered = new Set<string>();
  const check = () => {
    const now = new Map<string, EndedSignIn>();
    accounts().forEach((summary) => {
      const { account, deviceId, replacedSignIns, signIn } = summary;
      if (signIn && deviceId && replacedSignIns?.length && !recovered.has(signIn)) {
        const recovery = { account, signIn, deviceId, previous: replacedSignIns };
        recoveryListeners.forEach((listener) => listener(recovery));
        recovered.add(signIn);
      }
      if (summary.phase !== 'pending') {
        const entry: EndedSignIn = { account: summary.account, slot: summary.slot };
        if (summary.signIn) entry.signIn = summary.signIn;
        now.set(summary.slot, entry);
      }
    });
    const ended: EndedSignIn[] = [];
    let learned = false;
    known?.forEach((was, slot) => {
      const is = now.get(slot);
      if (is && is.account === was.account) {
        // Not known yet on one side: the same sign-in, as far as anyone
        // can tell, and one that is known stays so.
        if (is.signIn === undefined && was.signIn !== undefined) is.signIn = was.signIn;
        if (was.signIn === undefined) learned ||= is.signIn !== undefined;
        // The same sign-in, still listed; a sign-in that ended is never
        // listed again, whatever user signs in next.
        if (was.signIn === undefined || is.signIn === was.signIn) return;
      }
      ended.push(was);
    });
    ended.forEach(({ signIn }) => retireSignIn(signIn));
    const initial = known === undefined;
    known = now;
    const listed = new Set(Array.from(now.values(), (signIn) => signIn.account));
    const signInOf = new Map(Array.from(now.values(), (one) => [one.account, one.signIn]));
    last = { ended: [], listed, signInOf, initial: true, learned: false };
    if (!initial && ended.length === 0 && !learned) return;
    const change = { ended, listed, signInOf, initial, learned };
    listeners.forEach((listener) => listener(change));
  };
  check();
  return subscribe(check);
};
