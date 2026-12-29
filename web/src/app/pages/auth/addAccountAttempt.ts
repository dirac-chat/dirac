import type { AccountSummary, ResumeLogin } from '../../../backend/protocol.gen';
import { BackendError } from '../../../backend/client';
import type { AppBackend } from '../../state/backend';
import { isLoggedIn } from '../../state/backend';
import { CanceledSignIn } from './canceledSignIn';
import {
  PageSignIn,
  announceSignIn,
  signInAnswered,
  signInOn,
  signInOver,
  signInReplaced,
  signInsBefore,
  signInsSent,
} from './pageSignIns';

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
 * signed in already, is never touched. Nor is one that was opened since, in
 * any window: the backend refuses that. What could not be removed, as with
 * the connection lost, keeps its claim and is tried again.
 *
 * The sign-in pages keep their blank login here too, for the token it was
 * begun with. A sign-in they send takes it as an attempt does, and is given
 * up the same way once one that was sent after it signed in (`pageSignIns`).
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

/** How long after an attempt was canceled any tab removes what is left of it; the tab it was canceled in does at once. */
const CANCELED_PATIENCE_MS = 10_000;
/** The first wait before a removal that failed is tried again, twice as long each time, and the longest. */
const AGAIN_MS = 2_000;
const AGAIN_AT_MOST_MS = 5 * 60_000;
/** How long the account list may take to name a login that was just begun. */
export const LISTING_PATIENCE_MS = 10_000;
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

/** What the sign-ins of this tab's pages still run, for as long as they do. */
const pageRuns = new Set<Promise<unknown>>();

/** This tab's attempts, by pending key. */
const attemptsHere = new Map<string, { signedIn: () => void }>();

/** Who waits until no request is on its way on a pending key. */
const idleWaiters = new Set<{ key: string; goOn: () => void }>();

/** Pending keys this tab is removing. */
const ending = new Set<string>();

/** Pending keys this tab removed, or may not: nothing is left to end there. */
const removedHere = new Set<string>();

/** Pending keys whose removal failed in this tab, and how often. */
const failures = new Map<string, number>();

/** What ends the page sign-ins that were given up, for as long as it runs. */
const endings = new Set<Promise<void>>();

/** Tokens of this tab's attempts, by pending key, should storage fail. */
const tokensHere = new Map<string, string>();

const newToken = (): string => crypto.getRandomValues(new Uint32Array(4)).join('-');

/**
 * Removes what the attempt on `key` left there, as an abandoned login of it:
 * the backend does so only for the attempt's own token, and for no account
 * that was opened. Says whether that is settled: false if it is to be tried
 * again.
 */
const quietly = (backend: AppBackend, key: string): Promise<boolean> =>
  backend.client
    .request('accounts.remove', {
      account: key,
      reason: 'abandonedLogin',
      attempt: readClaims()[key]?.token ?? tokensHere.get(key),
    })
    .then(
      () => true,
      (error: unknown) =>
        error instanceof BackendError && (error.code === 'not_found' || error.code === 'conflict')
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
 * Whether a removal of `summary`, on the slot of the attempt on `key`, stopped
 * part way. The account does not say any more which session it was: the
 * backend tells by the attempt's token whether it may be finished.
 */
const removalStopped = (key: string, summary: AccountSummary): boolean =>
  failures.has(key) ||
  (!!readClaims()[key]?.token && !!summary.cleaning?.removing && !summary.cleaning.running);

/**
 * Ends what a canceled attempt left on `key`: the session its own sign-in
 * made, if that is what the slot holds (which signs its device out on the
 * homeserver), or the blank slot. Any other session on the slot stays.
 *
 * At once, also with a sign-in on its way there: the backend waits for the
 * homeserver's answer, signs out what it made, and lists no account for it.
 */
const endCanceled = async (backend: AppBackend, key: string): Promise<void> => {
  if (ending.has(key)) return;
  const sent = () => (inFlight.get(key) ?? 0) > 0;
  if (!removedHere.has(key)) {
    const slot = key.slice('pending:'.length);
    const summary = backend.accounts.all().find((each) => each.slot === slot);
    const { made = madeHere.get(key), token } = readClaims()[key] ?? {};
    // Another session than its own. A slot the list does not name is asked
    // for all the same: the list follows the backend, and may be between the
    // blank login and the account it became.
    if (summary && isLoggedIn(summary) && !isMade(summary, made) && !removalStopped(key, summary)) {
      // On an attempt's own slot, only its sign-in that is still to be
      // answered can have made it. On one of the pages', the answer tells.
      if (sent() && isPageSlot(key)) return;
      // The session the attempt made is still starting, and does not say
      // which it is yet: the claim stays, with it, for `settleClaims`.
      if (!sent() && made && summary.phase !== 'ready') return;
      // Not known to have made one, as when its tab went before the answer:
      // the backend tells by the token.
      if (!sent() && (made || !token)) {
        madeHere.delete(key);
        writeClaim(key, undefined);
        return;
      }
    }
    ending.add(key);
    // By the slot's key, whatever key the account has by now.
    const removed = await quietly(backend, key);
    ending.delete(key);
    if (!removed) {
      failures.set(key, (failures.get(key) ?? 0) + 1);
      // eslint-disable-next-line no-use-before-define, @typescript-eslint/no-use-before-define
      settleLater(backend, key);
      return;
    }
    failures.delete(key);
    removedHere.add(key);
  }
  // Its own end comes here again.
  if (sent()) return;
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
 * Gives sign-ins of the pages up: what they made is signed out again, now or
 * once each is answered. Nobody waits for that, as a homeserver may take its
 * time to sign one out.
 */
const giveUp = (backend: AppBackend, signIns: PageSignIn[]): void =>
  signIns.forEach((signIn) => {
    signInReplaced(signIn);
    if (signIn.key === undefined) return;
    const run = cancelClaim(backend, signIn.key).finally(() => endings.delete(run));
    endings.add(run);
  });

/** The page's sign-in on `key` is given up: what it made is signed out again. */
export const giveUpPageSignIn = (backend: AppBackend, key: string): void => {
  const signIn = signInOn(key);
  if (signIn) giveUp(backend, [signIn]);
};

const madeOn = (key: string): MadeSession | undefined =>
  readClaims()[key]?.made ?? madeHere.get(key);

/** The account of a sign-in of the pages opens, or could not start: its slot is no one's any more. */
const leaveSlot = (signIn: PageSignIn): void => {
  signInOver(signIn);
  if (signIn.key === undefined) return;
  if (inFlight.has(signIn.key) || madeOn(signIn.key)) releaseClaim(signIn.key);
  else freePageSlot(signIn.key);
};

/** An account of the pages opened, or the pages are gone: nothing is left to give up. */
export const pageSignInsOver = (): void => signInsSent().forEach(leaveSlot);

/** The sign-in of the pages on `key` ended before it was sent. */
export const pageSignInEnded = (key: string): void => {
  const signIn = signInOn(key);
  if (signIn) leaveSlot(signIn);
};

/** The account `account` that the pages signed in to could not be opened: it stays, and is said. */
export const pageSignInFailed = (account: string): void =>
  signInsSent()
    .filter((one) => one.account === account)
    .forEach(leaveSlot);

/**
 * The page goes for `signIn`, a sign-on that comes back to a new one: those
 * before it cannot open here any more, so they are given up. Waits `ms` at
 * most until they are signed out.
 */
export const leaveForSignOn = (
  backend: AppBackend,
  signIn: PageSignIn,
  ms: number
): Promise<unknown> => {
  giveUp(backend, signInsBefore(signIn));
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

/** Runs `run` for `runOnSlot`; `signIn` is the pages' one it is for, if it is one of theirs. */
const runThere = async <T>(
  backend: AppBackend,
  key: string,
  run: () => Promise<T>,
  made: (result: T) => MadeSession | undefined,
  signIn?: PageSignIn
): Promise<T> => {
  if (isCanceled(key)) throw new CanceledSignIn();
  if (signIn) {
    const token = readClaims()[key]?.token ?? tokensHere.get(key);
    writeClaim(key, { state: 'open', at: Date.now(), page: true, token });
  }
  inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
  const done = () => {
    const left = (inFlight.get(key) ?? 1) - 1;
    if (left > 0) {
      inFlight.set(key, left);
      return;
    }
    inFlight.delete(key);
    idleWaiters.forEach((waiter) => {
      if (waiter.key === key) waiter.goOn();
    });
  };
  /** Nothing of the page's is on the slot any more, or never was. */
  const free = () => {
    if (!signIn || inFlight.has(key) || !signInsSent().includes(signIn)) return;
    signInOver(signIn);
    freePageSlot(key);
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
  if (!isLoggedInAs(result)) {
    // A window's token is still to be redeemed on the slot.
    if (typeof result !== 'string') free();
    return result;
  }
  attemptsHere.get(key)?.signedIn();
  if (!signIn || !signInsSent().includes(signIn)) return result;
  const { account, switched } = result;
  const before = signInsBefore(signIn);
  // The same person signed in twice: the session of the first is the one the
  // second came to, not one from before, and stays.
  const kept = before.find(
    (one) => switched && one.key !== undefined && madeOn(one.key)?.userId === account
  );
  if (kept || (!session && !switched)) free();
  else signInAnswered(signIn, account);
  giveUp(
    backend,
    before.filter((one) => one !== kept)
  );
  return kept ? { ...result, switched: false } : result;
};

/**
 * Runs a sign-in request on the pending account `key`. One whose attempt
 * was canceled before it starts does not start; one canceled while it ran
 * signs out the session it made (`made` names it from the request's
 * result: the user and device of a session the sign-in made anew, nothing
 * for one that switched to an account signed in already) and ends as
 * `CanceledSignIn`. One of the sign-in pages is given up once one they sent
 * after it signed in, and ends then as one that was replaced.
 */
export const runOnSlot = <T>(
  backend: AppBackend,
  key: string,
  run: () => Promise<T>,
  made: (result: T) => MadeSession | undefined
): Promise<T> => {
  if (!isPageSlot(key) || isCanceled(key)) return runThere(backend, key, run, made);
  const signIn = signInOn(key) ?? announceSignIn(key);
  const replaced = new Promise<never>((_, reject) => {
    signIn.replaced.add(() => reject(new CanceledSignIn(true)));
  });
  const running = runThere(backend, key, run, made, signIn);
  pageRuns.add(running);
  const over = () => pageRuns.delete(running);
  running.then(over, over);
  // Its form hears at once that another took its place, not when it is answered.
  return Promise.race([running, replaced]);
};

/** Pending keys that are looked at again once their timer ends. */
const again = new Set<string>();

/** Looks again at what the canceled attempt on `key` left, once that is due. */
const settleLater = (backend: AppBackend, key: string): void => {
  if (again.has(key)) return;
  const failed = failures.get(key);
  const wait =
    failed === undefined
      ? (readClaims()[key]?.at ?? 0) + CANCELED_PATIENCE_MS - Date.now()
      : Math.min(AGAIN_MS * 2 ** (failed - 1), AGAIN_AT_MOST_MS);
  again.add(key);
  window.setTimeout(() => {
    again.delete(key);
    if (isCanceled(key)) endCanceled(backend, key).catch(() => undefined);
  }, Math.max(wait, 0));
};

/**
 * Ends what canceled attempts left, in any tab: a session one of them
 * recorded as its own, or made without a word, a blank slot, the claims of
 * slots gone. A slot holding any other session is left as it is.
 */
export const settleClaims = (backend: AppBackend): void => {
  const now = Date.now();
  Object.entries(readClaims()).forEach(([key, claim]) => {
    const slot = key.slice('pending:'.length);
    const summary = backend.accounts.all().find((each) => each.slot === slot);
    if (!summary) {
      // One just begun may not be listed yet.
      const mayCome = claim.page || claim.state === 'open' || failures.has(key);
      if (!mayCome || now - claim.at > LISTING_PATIENCE_MS) writeClaim(key, undefined);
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
    if ((inFlight.get(key) ?? 0) > 0 || failures.has(key)) return;
    if (isLoggedIn(summary)) {
      if (isMade(summary, claim.made)) {
        endCanceled(backend, key).catch(() => undefined);
      } else if (claim.token && (!claim.made || removalStopped(key, summary))) {
        settleLater(backend, key);
      } else if (summary.phase === 'ready') {
        // A session the attempt cannot tell for its own: it stays, and so
        // does nothing of the claim.
        writeClaim(key, undefined);
      }
      return;
    }
    settleLater(backend, key);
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

  /** Its account opened: it cannot be given up any more. */
  private finished = false;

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

  /** A sign-in on this attempt's slot went through. */
  succeeded = false;

  /** It takes the place of a sign-on still awaited. */
  signedIn(): void {
    this.succeeded = true;
    this.voidDeparture();
  }

  private voidDeparture(): void {
    if (this.departure) voided.add(this.departure.id);
    this.departure = undefined;
  }

  /**
   * Waits until no request of this attempt is on its way: a sign-on that
   * comes back while one is counts once that one was refused.
   */
  async idle(): Promise<void> {
    const key = this.taken;
    if (key === undefined || !inFlight.has(key)) return;
    await new Promise<void>((resolve) => {
      const waiter = {
        key,
        goOn: () => {
          idleWaiters.delete(waiter);
          resolve();
        },
      };
      idleWaiters.add(waiter);
    });
  }

  /** Gives the attempt up: nothing it started may sign in any more. */
  cancel(): void {
    if (this.canceled || this.finished) return;
    this.canceled = true;
    this.voidDeparture();
    if (this.taken) cancelClaim(this.backend, this.taken).catch(() => undefined);
  }

  /**
   * The attempt opened its account: its slot is no one's any more. One that
   * was here already (`switched`) is not on that slot, so what is still on
   * its way there is given up.
   */
  finish(switched = false): void {
    this.finished = true;
    this.departure = undefined;
    if (!this.taken) return;
    if (switched && (inFlight.get(this.taken) ?? 0) > 0) {
      cancelClaim(this.backend, this.taken).catch(() => undefined);
    } else releaseClaim(this.taken);
  }
}
