import type { AccountSummary, ResumeLogin } from '../../../backend/protocol.gen';
import type { AppBackend } from '../../state/backend';
import { isLoggedIn } from '../../state/backend';
import { CanceledSignIn } from './canceledSignIn';

export { CanceledSignIn };

/**
 * Add Account signs in on a pending account of its own for each attempt,
 * never on one another tab or another attempt may use. The slots taken so
 * are listed for every tab of the browser (the backend is shared by them),
 * with whether the attempt was canceled, and the session its own sign-in
 * made, if one came back: a canceled attempt's sign-in that comes through
 * after all is signed out again, by whichever tab sees it, and the sign-in
 * pages' shared blank login (`pendingAccount`) never picks a listed slot.
 *
 * What a canceled attempt ends is only ever what it made itself: its blank
 * slot, or the session whose user and device its own sign-in returned,
 * while that very session is what its slot holds. Never an account by its
 * key, never "whatever is signed in there": an account that was signed in
 * before the attempt, or that the attempt switched to because it was
 * signed in already, is never touched.
 */
const CLAIMS = 'dirac.addAccountClaims';

/** The session an attempt's own sign-in made, as the homeserver named it. */
export type MadeSession = { userId: string; deviceId: string };

/**
 * A claim: whether its attempt was canceled, the session its own sign-in
 * made, and the token the attempt began its login with, which the backend
 * asks of a removal for an abandoned login (`accounts.remove`).
 */
type Claim = { state: 'open' | 'canceled'; at: number; made?: MadeSession; token?: string };
type Claims = Record<string, Claim>;

/** How long a canceled attempt's blank slot is left before it is removed: past every wait for a sign-in (a sign-on in the system's browser waits five minutes). */
const CANCELED_PATIENCE_MS = 6 * 60_000;
/** How long an open attempt's claim is kept when its tab went away without a word. */
const OPEN_PATIENCE_MS = 24 * 60 * 60_000;

const readClaims = (): Claims => {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(CLAIMS) ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Claims) : {};
  } catch {
    return {};
  }
};

const writeClaim = (key: string, claim: Claim | undefined): void => {
  const claims = readClaims();
  if (claim) claims[key] = claim;
  else delete claims[key];
  try {
    if (Object.keys(claims).length === 0) window.localStorage.removeItem(CLAIMS);
    else window.localStorage.setItem(CLAIMS, JSON.stringify(claims));
  } catch {
    // Without storage, the attempt is still canceled in this tab.
  }
};

/** Whether an Add Account attempt took the pending account `key`. */
export const isClaimed = (key: string): boolean => key in readClaims();

/** Pending keys whose attempt this tab canceled, before the claim list had a word of it. */
const canceledHere = new Set<string>();

/** Sessions this tab's canceled attempts made, by pending key, should storage fail. */
const madeHere = new Map<string, MadeSession>();

/** Whether the attempt that took `key` was canceled. */
export const isCanceled = (key: string): boolean =>
  canceledHere.has(key) || readClaims()[key]?.state === 'canceled';

/** In this tab: pending keys with a sign-in request on its way, and how many. */
const inFlight = new Map<string, number>();

/** This tab's attempts, by pending key. */
const attemptsHere = new Map<string, { sent: () => void }>();

/** Tokens of this tab's attempts, by pending key, should storage fail. */
const tokensHere = new Map<string, string>();

/** Removes what the attempt on `key` left there, as an abandoned login of it. */
const quietly = (backend: AppBackend, key: string): Promise<void> =>
  backend.client
    .request('accounts.remove', {
      account: key,
      reason: 'abandonedLogin',
      attempt: readClaims()[key]?.token ?? tokensHere.get(key),
    })
    .then(
      () => undefined,
      () => undefined
    );

/**
 * Whether `summary`, the account on an attempt's slot, is exactly the
 * session that attempt's own sign-in made: the same user and the same
 * device, a device ID being one session's alone.
 */
const isMade = (summary: AccountSummary, made: MadeSession | undefined): boolean =>
  !!made &&
  !!made.deviceId &&
  summary.userId === made.userId &&
  summary.deviceId === made.deviceId &&
  summary.account === made.userId;

/**
 * Ends what a canceled attempt left on `key`: the session its own sign-in
 * made, if that is what the slot holds (which signs its device out on the
 * homeserver), or the blank slot. Anything else on the slot stays as it is.
 * Never while a request of this tab is still on its way there: that
 * request's own end does it, once the homeserver answered.
 */
const endCanceled = async (backend: AppBackend, key: string): Promise<void> => {
  if ((inFlight.get(key) ?? 0) > 0) return;
  const slot = key.slice('pending:'.length);
  const summary = backend.accounts.all().find((each) => each.slot === slot);
  const made = readClaims()[key]?.made ?? madeHere.get(key);
  if (summary && !isLoggedIn(summary)) {
    // Still the blank login the attempt took.
    await quietly(backend, key);
  } else if (summary && isMade(summary, made)) {
    // The session the attempt's own sign-in made, on the attempt's own
    // slot: that slot, by its key, whatever key the account has by now.
    await quietly(backend, key);
  } else if (summary && made && summary.phase !== 'ready') {
    // The session the attempt made is still starting, and does not say
    // which it is yet: the claim stays, with it, for `settleClaims`.
    return;
  }
  // The claim goes; this tab still knows the attempt was canceled.
  madeHere.delete(key);
  writeClaim(key, undefined);
};

/** The attempt that took `key` is over: its sign-in opened, nothing is left to end. */
export const releaseClaim = (key: string): void => {
  madeHere.delete(key);
  writeClaim(key, undefined);
};

/** The attempt on `key` was canceled: what it made, now or when its answer comes, goes again. */
export const cancelClaim = (backend: AppBackend, key: string): Promise<void> => {
  canceledHere.add(key);
  writeClaim(key, { ...readClaims()[key], state: 'canceled', at: Date.now() });
  return endCanceled(backend, key);
};

/** Records with the claim on `key` the session its own sign-in made. */
const recordMade = (key: string, made: MadeSession): void => {
  madeHere.set(key, made);
  const claim = readClaims()[key];
  writeClaim(key, {
    ...claim,
    state: claim?.state ?? 'canceled',
    at: claim?.at ?? Date.now(),
    made,
  });
};

/**
 * Runs a sign-in request on the pending account `key`. One whose attempt
 * was canceled before it starts does not start; one canceled while it ran
 * signs out the session it made (`made` names it from the request's
 * result: the user and device of a session the sign-in made anew, nothing
 * for one that switched to an account signed in already) and ends as
 * `CanceledSignIn`. On a slot no attempt took, it only runs.
 */
export const runOnSlot = async <T>(
  backend: AppBackend,
  key: string,
  run: () => Promise<T>,
  made: (result: T) => MadeSession | undefined
): Promise<T> => {
  if (isCanceled(key)) throw new CanceledSignIn();
  attemptsHere.get(key)?.sent();
  inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
  const done = () => {
    const left = (inFlight.get(key) ?? 1) - 1;
    if (left > 0) inFlight.set(key, left);
    else inFlight.delete(key);
  };
  let result: T;
  try {
    result = await run();
  } catch (error) {
    done();
    if (isCanceled(key)) {
      await endCanceled(backend, key);
      throw new CanceledSignIn();
    }
    throw error;
  }
  done();
  const session = made(result);
  // Known until its account is opened: it may still be given up.
  if (session && (isCanceled(key) || isClaimed(key))) recordMade(key, session);
  if (isCanceled(key)) {
    await endCanceled(backend, key);
    throw new CanceledSignIn();
  }
  return result;
};

/**
 * Ends what canceled attempts left, in any tab: a session one of them
 * recorded as its own, the blank slot of one long past, the claims of
 * slots gone. A slot holding any other session is left as it is.
 */
export const settleClaims = (backend: AppBackend): void => {
  const now = Date.now();
  Object.entries(readClaims()).forEach(([key, claim]) => {
    const slot = key.slice('pending:'.length);
    const summary = backend.accounts.all().find((each) => each.slot === slot);
    if (!summary) {
      writeClaim(key, undefined);
      return;
    }
    if (claim.state === 'open') {
      if (now - claim.at > OPEN_PATIENCE_MS) writeClaim(key, undefined);
      return;
    }
    if ((inFlight.get(key) ?? 0) > 0) return;
    if (isLoggedIn(summary)) {
      if (isMade(summary, claim.made)) {
        endCanceled(backend, key).catch(() => undefined);
      } else if (summary.phase === 'ready') {
        // A session the attempt cannot tell for its own: it stays, and so
        // does nothing of the claim.
        writeClaim(key, undefined);
      }
      return;
    }
    if (now - claim.at > CANCELED_PATIENCE_MS) {
      endCanceled(backend, key).catch(() => undefined);
    }
  });
};

/** Sign-ons of this tab that were given up: their return says so. */
const voided = new Set<string>();

/** Whether the sign-on `id` was one of this tab's, given up since. */
export const wasVoided = (id: string): boolean => voided.has(id);

let attempts = 0;

/**
 * One attempt of Add Account: the pending account it signs in on, taken
 * when first asked for, and the single sign-on it waits for, if any.
 */
export class AddAccountAttempt {
  readonly id = `${Date.now().toString(36)}-${(attempts += 1)}-${crypto
    .getRandomValues(new Uint32Array(2))
    .join('')}`;

  private key?: Promise<string>;

  /** The pending account's key, once it is known. */
  taken?: string;

  canceled = false;

  private departure?: { id: string; server: string; slot: string };

  private readonly backend: AppBackend;

  constructor(backend: AppBackend, private readonly recovery?: ResumeLogin) {
    this.backend = backend;
  }

  /** The pending account this attempt signs in on, its own. */
  slot(): Promise<string> {
    if (!this.key) {
      const token = crypto.getRandomValues(new Uint32Array(4)).join('-');
      this.key = this.backend.client
        .request('accounts.beginLogin', {
          attempt: token,
          ...(this.recovery && { resume: this.recovery }),
        })
        .then(({ account }) => {
          tokensHere.set(account, token);
          attemptsHere.set(account, this);
          writeClaim(account, { state: 'open', at: Date.now(), token });
          this.taken = account;
          if (this.canceled) cancelClaim(this.backend, account).catch(() => undefined);
          return account;
        });
      this.key.catch(() => {
        this.key = undefined;
      });
    }
    return this.key;
  }

  async confirmRecovery(): Promise<string> {
    const pending = this.taken;
    const token = pending && tokensHere.get(pending);
    if (!pending || !token || this.canceled || isCanceled(pending)) throw new CanceledSignIn();
    return this.backend.client.request('accounts.confirmRecovery', { pending, attempt: token });
  }

  /** Whether a request of this attempt is on its way, or a sign-on is awaited. */
  busy(): boolean {
    return (
      (this.taken !== undefined && (inFlight.get(this.taken) ?? 0) > 0) ||
      this.departure !== undefined
    );
  }

  /** Single sign-on in a window of its own left for `id`; one before it is given up. */
  depart(id: string, server: string, slot: string): boolean {
    if (this.canceled || slot !== this.taken) return false;
    if (this.departure) voided.add(this.departure.id);
    this.departure = { id, server, slot };
    return true;
  }

  /**
   * The sign-on `id` came back: what it was for, if it is the one this
   * attempt waits for, however long it took. It is not awaited any more then.
   */
  arrive(id: string): { server: string; slot: string } | undefined {
    const awaited = this.departure;
    if (!awaited || awaited.id !== id || this.canceled) return undefined;
    this.departure = undefined;
    return { server: awaited.server, slot: awaited.slot };
  }

  /** A sign-in was sent on this attempt's slot: it takes the place of a sign-on still awaited. */
  sent(): void {
    if (this.departure) voided.add(this.departure.id);
    this.departure = undefined;
  }

  /** Gives the attempt up: nothing it started may sign in any more. */
  cancel(): void {
    if (this.canceled) return;
    this.canceled = true;
    this.sent();
    if (this.taken) cancelClaim(this.backend, this.taken).catch(() => undefined);
  }

  /**
   * The attempt opened its account: its slot is no one's any more. One that
   * was here already (`switched`) is not on that slot, so what is still on
   * its way there is given up.
   */
  finish(switched = false): void {
    this.departure = undefined;
    if (!this.taken) return;
    if (switched && (inFlight.get(this.taken) ?? 0) > 0) {
      cancelClaim(this.backend, this.taken).catch(() => undefined);
    } else releaseClaim(this.taken);
  }
}
