import { BackendError } from '../../../backend/client';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { isToBeSent, type OutboxEntry } from '../../state/outbox/outbox';
import { onSignInRecovered } from '../../state/signIns';

/**
 * Whether `error` says the homeserver refused the account's session as the
 * command went: the session may come back by itself, as the account's
 * summary will say, and what was being sent goes again then.
 */
export const sessionRefused = (error: unknown): boolean =>
  error instanceof BackendError &&
  error.code === 'matrix' &&
  error.matrix?.errcode === 'M_UNKNOWN_TOKEN';

/** Whether the summary shows the session of `signIn` as refused, which may come back. */
export const shownRefused = (summary: AccountSummary | undefined, signIn: string | undefined) =>
  summary !== undefined &&
  summary.signIn === signIn &&
  (summary.attention === 'loggedOut' || summary.attention === 'softLogout');

type Summaries = {
  get(key: string): AccountSummary | undefined;
  subscribe(listener: () => void): () => void;
};

/**
 * How long a refusal answered to a command may go before the account shows
 * it: the summary follows the answer by moments.
 */
export const REFUSAL_SHOWN_WITHIN_MS = 30_000;

/**
 * Waits, after a command met the refusal of the session of `signIn`, for the
 * session to come back. Answers `back` once the account shows it ended and
 * then no longer does; `gone` when the account or its sign-in went, or
 * `stop` fired; `unshown` when the account never showed the refusal within
 * `REFUSAL_SHOWN_WITHIN_MS`: the refusal was then not the session's, and the
 * command failed as any other.
 */
export const untilSessionBack = (
  summaries: Summaries,
  account: string,
  signIn: string | undefined,
  stop: AbortSignal,
  shownWithinMs = REFUSAL_SHOWN_WITHIN_MS
): Promise<'back' | 'gone' | 'unshown'> =>
  new Promise((resolve) => {
    let seen = false;
    let unsubscribe = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onStop = () => {};
    const settle = (outcome: 'back' | 'gone' | 'unshown') => {
      unsubscribe();
      if (timer !== undefined) clearTimeout(timer);
      stop.removeEventListener('abort', onStop);
      resolve(outcome);
    };
    onStop = () => settle('gone');
    const check = () => {
      const summary = summaries.get(account);
      if (summary === undefined || summary.signIn !== signIn) {
        settle('gone');
        return;
      }
      if (shownRefused(summary, signIn)) {
        seen = true;
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        return;
      }
      if (seen && summary.phase === 'ready') settle('back');
    };
    if (stop.aborted) {
      resolve('gone');
      return;
    }
    stop.addEventListener('abort', onStop);
    unsubscribe = summaries.subscribe(check);
    timer = setTimeout(() => {
      if (!seen) settle('unshown');
    }, shownWithinMs);
    check();
  });

/**
 * Entries of a sign-in whose session the homeserver refused, kept while its
 * client is not shown: the client of an account with an ended session
 * gives way to the screen that says so, and what it was sending, files held
 * only in this tab included, goes on once the session is back.
 */
const parked = new Map<string, OutboxEntry[]>();

const parkingKey = (account: string, signIn: string | undefined) => `${account}\n${signIn ?? ''}`;

/** Keeps `entries` for the next manager of the same sign-in. */
export const parkEntries = (
  account: string,
  signIn: string | undefined,
  entries: readonly OutboxEntry[]
) => {
  if (entries.length === 0) return;
  // Nothing of them is under way any longer.
  parked.set(
    parkingKey(account, signIn),
    entries.map((entry) => ({
      ...entry,
      direct: undefined,
      retryAt: undefined,
      heldElsewhere: undefined,
    }))
  );
};

/**
 * Takes the entries kept for this sign-in, and forgets those of the
 * account's other sign-ins: they belong to a session that did not come back,
 * and that this one did not replace.
 */
export const takeParkedEntries = (account: string, signIn: string | undefined): OutboxEntry[] => {
  const key = parkingKey(account, signIn);
  const entries = parked.get(key) ?? [];
  Array.from(parked.keys()).forEach((other) => {
    if (other === key || other.startsWith(`${account}\n`)) parked.delete(other);
  });
  return entries;
};

// The same user signed in again: as what is written down does (`journal.ts`),
// what only this tab holds waits there until it is sent again.
onSignInRecovered(({ account, signIn, previous }) => {
  const entries = previous.flatMap((one) => parked.get(parkingKey(account, one)) ?? []);
  if (entries.length === 0) return;
  previous.forEach((one) => parked.delete(parkingKey(account, one)));
  parkEntries(
    account,
    signIn,
    entries.map((entry) => (isToBeSent(entry) ? { ...entry, status: 'failed' } : entry))
  );
});
