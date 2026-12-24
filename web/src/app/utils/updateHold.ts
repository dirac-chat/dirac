import { SENDING_LOCK } from '../../backend/workerControl';

/**
 * The desktop app's hold on submissions while it installs an update: the
 * installer closes the app, so nothing new is submitted meanwhile (see
 * `followUpdateInstall`). Kept apart from the shell's API so that it can be
 * tested.
 */

/**
 * How long submissions stay stopped without the app closing. The installer
 * closes it within moments of this window's answer (the Windows installer
 * once unpacked, a restart elsewhere), and the app says so when it does not
 * install after all; still open after this, that word was missed.
 */
export const INSTALL_HOLD_LIMIT_MS = 60_000;

let installing = false;
let endTimer: ReturnType<typeof setTimeout> | undefined;

/** What says whether closing the app now would lose a message, by account. */
const inHandChecks = new Set<() => boolean>();

/**
 * Registers what says whether closing the app now would lose a message the
 * page is preparing. The answer to an update's hold carries it, as it is at
 * that instant.
 */
export const followSendsInHand = (inHand: () => boolean): (() => void) => {
  inHandChecks.add(inHand);
  return () => {
    inHandChecks.delete(inHand);
  };
};

export const anySendsInHand = (): boolean =>
  [...inHandChecks].some((inHand) => {
    try {
      return inHand();
    } catch {
      return true;
    }
  });

/**
 * In a browser every tab of the app shares one backend, and the first tab to
 * load a new version takes it over from the others. A tab with a message in
 * hand holds this lock, shared, so that a reload into an update, which asks
 * for it alone, waits until no tab has anything left to lose.
 */
// It is the backend workers' too (`workerControl.ts`).
const sendingOwners = new Set<string>();
let releaseSending: (() => void) | undefined;

/** Follows whether `owner` (an account's send queue) has a message in hand. */
export const noteSendsInHand = (owner: string, inHand: boolean) => {
  if (inHand) sendingOwners.add(owner);
  else sendingOwners.delete(owner);
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks) return;
  if (sendingOwners.size > 0 && !releaseSending) {
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    releaseSending = release;
    // A newer build's worker takes it from the tabs when an older worker
    // waits for it that they no longer use (`letOlderWorkerStop`): asked for
    // again, for as long as something is in hand.
    const hold = () => {
      locks
        .request(SENDING_LOCK, { mode: 'shared' }, () => held)
        .catch((error: unknown) => {
          if (releaseSending === release && (error as Error)?.name === 'AbortError') hold();
        });
    };
    hold();
  } else if (sendingOwners.size === 0 && releaseSending) {
    releaseSending();
    releaseSending = undefined;
  }
};

/** Whether any account of this page has a message in hand, as they last noted it. */
export const someSendsInHand = (): boolean => sendingOwners.size > 0;

/** Resolves once no tab of the app has a message in hand. */
export const noSendsInAnyTab = async (): Promise<void> => {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks) return;
  await locks.request(SENDING_LOCK, { mode: 'exclusive' }, () => undefined);
};

/**
 * Whether the desktop app is installing an update, and submissions are
 * stopped.
 */
export const isInstallingUpdate = (): boolean => installing;

export type HoldEvents = {
  /** Follows the app's word that the hold starts (`true`) or ends. */
  listen: (onHold: (holding: boolean) => void) => () => void;
  /** Tells the app that submissions stopped, with whether a message is in hand. */
  answer: (inHand: boolean) => void;
  /**
   * Lets what the page has just written reach the app before it answers:
   * the app may end right after the answer.
   */
  settle?: () => Promise<void>;
  limitMs?: number;
};

/**
 * Follows the hold. Submissions stop at once, and the app is answered, so
 * that nothing submitted can fall between its last question about a message
 * being prepared and the installer closing the app. They start again at the
 * app's word; and when this page misses that word, once a follower is set up
 * again or after the limit, so that the composer never ignores Enter for
 * good.
 */
export const followHold = (
  { listen, answer, settle, limitMs = INSTALL_HOLD_LIMIT_MS }: HoldEvents,
  onChange: (installing: boolean) => void
): (() => void) => {
  const set = (now: boolean) => {
    clearTimeout(endTimer);
    endTimer = undefined;
    installing = now;
    onChange(now);
  };
  // A hold whose end an earlier follower missed ends here.
  set(false);
  const stop = listen((holding) => {
    set(holding);
    if (!holding) return;
    endTimer = setTimeout(() => set(false), limitMs);
    // As it is now that submissions stopped.
    const inHand = anySendsInHand();
    if (!settle) {
      answer(inHand);
      return;
    }
    settle()
      .catch(() => undefined)
      .then(() => answer(inHand));
  });
  return () => {
    clearTimeout(endTimer);
    endTimer = undefined;
    installing = false;
    stop();
  };
};
