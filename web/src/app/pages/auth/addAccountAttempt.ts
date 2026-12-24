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
 *
 * The sign-in pages keep their blank login here too, for the token it was
 * begun with. A sign-in they send takes it as an attempt does, so that one
 * sent after it can give it up the same way (`giveUpPageSignIns`).
 */
const CLAIMS = 'dirac.addAccountClaims';

/** The session an attempt's own sign-in made, as the homeserver named it. */
export type MadeSession = { userId: string; deviceId: string };

/**
 * A claim: whether its attempt was canceled, the session its own sign-in
 * made, and the token the attempt began its login with, which the backend
 * asks of a removal for an abandoned login (`accounts.remove`). The sign-in
 * pages' slots (`page`) are `blank` while no sign-in of theirs is on it.
 */
type Claim = {
  state: 'blank' | 'open' | 'canceled';
  at: number;
  made?: MadeSession;
  token?: string;
  page?: boolean;
};
type Claims = Record<string, Claim>;

/** How long a canceled attempt's blank slot is left before it is removed: past every wait for a sign-in (a sign-on in the system's browser waits five minutes). */
const CANCELED_PATIENCE_MS = 6 * 60_000;
/** How long the account list may take to name a login that was just begun. */
const LISTING_PATIENCE_MS = 10_000;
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

/** Whether an Add Account attempt, or a sign-in a page sent, took the pending account `key`. */
export const isClaimed = (key: string): boolean => {
  const state = readClaims()[key]?.state;
  return state !== undefined && state !== 'blank';
};

/** Pending keys whose attempt this tab canceled, before the claim list had a word of it. */
const canceledHere = new Set<string>();

/** Sessions this tab's canceled attempts made, by pending key, should storage fail. */
const madeHere = new Map<string, MadeSession>();

/** Whether the attempt that took `key` was canceled. */
export const isCanceled = (key: string): boolean =>
  canceledHere.has(key) || readClaims()[key]?.state === 'canceled';

/** In this tab: pending keys with a sign-in request on its way, and how many. */
const inFlight = new Map<string, number>();

/** The slots this tab's sign-in pages began or picked up. */
const pageSlots = new Set<string>();

/** Whether `key` is a slot of the sign-in pages. */
export const isPageSlot = (key: string): boolean => pageSlots.has(key) || !!readClaims()[key]?.page;

/** The sign-ins this tab's pages sent, by slot, until their account opens: how each hears that another was sent. */
const pageSignIns = new Map<string, Set<() => void>>();

/** What those still run, for as long as they do. */
const pageRuns = new Set<Promise<unknown>>();

/** This tab's attempts, by pending key. */
const attemptsHere = new Map<string, { sent: () => void }>();

/** Slots of this tab's page sign-ins that were given up, until the later one came to something. */
const givenUp = new Set<string>();

/** Pending keys this tab is removing. */
const ending = new Set<string>();

/** What ends the page sign-ins that were given up, for as long as it runs. */
const endings = new Set<Promise<void>>();

/** Tokens of this tab's attempts, by pending key, should storage fail. */
const tokensHere = new Map<string, string>();

const newToken = (): string => crypto.getRandomValues(new Uint32Array(4)).join('-');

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
  if ((inFlight.get(key) ?? 0) > 0 || ending.has(key) || givenUp.has(key)) return;
  const slot = key.slice('pending:'.length);
  const summary = backend.accounts.all().find((each) => each.slot === slot);
  const made = readClaims()[key]?.made ?? madeHere.get(key);
  if (summary && !isLoggedIn(summary)) {
    // Still the blank login the attempt took.
    ending.add(key);
    await quietly(backend, key);
  } else if (summary && isMade(summary, made)) {
    // The session the attempt's own sign-in made, on the attempt's own
    // slot: that slot, by its key, whatever key the account has by now.
    ending.add(key);
    await quietly(backend, key);
  } else if (summary && made && summary.phase !== 'ready') {
    // The session the attempt made is still starting, and does not say
    // which it is yet: the claim stays, with it, for `settleClaims`.
    return;
  }
  ending.delete(key);
  // The claim goes; this tab still knows the attempt was canceled.
  madeHere.delete(key);
  writeClaim(key, undefined);
};

/** The attempt that took `key` is over: its sign-in opened, nothing is left to end. */
export const releaseClaim = (key: string): void => {
  madeHere.delete(key);
  writeClaim(key, undefined);
};

const markCanceled = (key: string): void => {
  canceledHere.add(key);
  writeClaim(key, { ...readClaims()[key], state: 'canceled', at: Date.now() });
};

/** The attempt on `key` was canceled: what it made, now or when its answer comes, goes again. */
export const cancelClaim = (backend: AppBackend, key: string): Promise<void> => {
  markCanceled(key);
  return endCanceled(backend, key);
};

/** The page's sign-in on `key` came to nothing, or to no session there: the slot is blank again. */
const freePageSlot = (key: string): void => {
  pageSignIns.delete(key);
  writeClaim(key, {
    state: 'blank',
    at: Date.now(),
    page: true,
    token: readClaims()[key]?.token ?? tokensHere.get(key),
  });
};

/**
 * A slot of the sign-in pages' own: a blank login they left before, in any
 * tab, or a new one.
 */
export const pageSlot = async (backend: AppBackend): Promise<string> => {
  const claims = readClaims();
  const existing = backend.accounts.all().find(({ account, phase, cleaning }) => {
    const { state, page, token } = claims[account] ?? {};
    return phase === 'pending' && !cleaning && state === 'blank' && page && token;
  });
  if (existing) {
    pageSlots.add(existing.account);
    return existing.account;
  }
  const token = newToken();
  const { account } = await backend.client.request('accounts.beginLogin', { attempt: token });
  tokensHere.set(account, token);
  pageSlots.add(account);
  freePageSlot(account);
  return account;
};

/**
 * Another sign-in of this tab's pages is about to be sent: those before it
 * are given up, answered or not. What they made is signed out again once the
 * later one came to something (`endGivenUp`).
 */
export const giveUpPageSignIns = (): void => {
  const before = Array.from(pageSignIns);
  pageSignIns.clear();
  before.forEach(([key, hear]) => {
    givenUp.add(key);
    markCanceled(key);
    hear.forEach((replaced) => replaced());
  });
};

/**
 * Ends the page sign-ins that were given up, now or once each is answered:
 * nobody waits for that, as a homeserver may take its time to sign one out.
 * One whose account the later sign-in switched to (`kept`, a user: the same
 * person signed in twice) stays, as what the later one signed in to; returns
 * whether there was one.
 */
export const endGivenUp = (backend: AppBackend, kept?: string): boolean => {
  const before = Array.from(givenUp);
  givenUp.clear();
  const keptKey = before.find((key) => {
    const made = readClaims()[key]?.made ?? madeHere.get(key);
    return kept !== undefined && made?.userId === kept;
  });
  if (keptKey !== undefined) {
    canceledHere.delete(keptKey);
    writeClaim(keptKey, { ...readClaims()[keptKey], state: 'open', at: Date.now() });
    pageSignIns.set(keptKey, new Set());
  }
  before
    .filter((key) => key !== keptKey)
    .forEach((key) => {
      const run = endCanceled(backend, key).finally(() => endings.delete(run));
      endings.add(run);
    });
  return keptKey !== undefined;
};

/** The account of the pages' sign-in opened, or the pages are gone: nothing is left to give up. */
export const pageSignInsOver = (): void => {
  pageSignIns.forEach((_, key) => releaseClaim(key));
  pageSignIns.clear();
};

/** Before the page goes: ends what was given up, and waits `ms` at most until it is. */
export const settleGivenUp = (backend: AppBackend, ms: number): Promise<unknown> => {
  endGivenUp(backend);
  return Promise.race([
    Promise.allSettled([...endings, ...pageRuns]),
    new Promise((resolve) => {
      window.setTimeout(resolve, ms);
    }),
  ]);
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

/** Whether a request signed in, or switched: not one that only led to a token. */
const isLoggedInAs = (result: unknown): result is { account: string; switched: boolean } =>
  typeof result === 'object' && result !== null && 'account' in result && 'switched' in result;

/** Runs `run` for `runOnSlot`. */
const runThere = async <T>(
  backend: AppBackend,
  key: string,
  run: () => Promise<T>,
  made: (result: T) => MadeSession | undefined
): Promise<T> => {
  if (isCanceled(key)) throw new CanceledSignIn();
  const page = isPageSlot(key);
  if (page) {
    const token = readClaims()[key]?.token ?? tokensHere.get(key);
    writeClaim(key, { state: 'open', at: Date.now(), page: true, token });
  }
  attemptsHere.get(key)?.sent();
  inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
  const done = () => {
    const left = (inFlight.get(key) ?? 1) - 1;
    if (left > 0) inFlight.set(key, left);
    else inFlight.delete(key);
  };
  /** Nothing of the page's is on the slot any more, or never was. */
  const free = () => {
    if (page && !inFlight.has(key) && pageSignIns.has(key)) freePageSlot(key);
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
    free();
    if (page) endGivenUp(backend);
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
  if (!session) free();
  if (page && isLoggedInAs(result)) {
    const kept = result.switched ? result.account : undefined;
    // Not an account from before: the one given up a moment ago made it.
    if (endGivenUp(backend, kept)) return { ...result, switched: false };
  }
  return result;
};

/**
 * Runs a sign-in request on the pending account `key`. One whose attempt
 * was canceled before it starts does not start; one canceled while it ran
 * signs out the session it made (`made` names it from the request's
 * result: the user and device of a session the sign-in made anew, nothing
 * for one that switched to an account signed in already) and ends as
 * `CanceledSignIn`. One of the sign-in pages is given up by the next one they
 * send, and ends then as one that was replaced.
 */
export const runOnSlot = <T>(
  backend: AppBackend,
  key: string,
  run: () => Promise<T>,
  made: (result: T) => MadeSession | undefined
): Promise<T> => {
  if (!isPageSlot(key) || isCanceled(key)) return runThere(backend, key, run, made);
  const hear = pageSignIns.get(key) ?? new Set();
  pageSignIns.set(key, hear);
  const replaced = new Promise<never>((_, reject) => {
    hear.add(() => reject(new CanceledSignIn(true)));
  });
  const running = runThere(backend, key, run, made);
  pageRuns.add(running);
  const over = () => pageRuns.delete(running);
  running.then(over, over);
  // Its form hears at once that another took its place, not when it is answered.
  return Promise.race([running, replaced]);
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
      if (!claim.page || now - claim.at > LISTING_PATIENCE_MS) writeClaim(key, undefined);
      return;
    }
    if (claim.state === 'blank') {
      // Signed in by something else: not a blank login any more.
      if (isLoggedIn(summary)) writeClaim(key, undefined);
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
      const token = newToken();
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
