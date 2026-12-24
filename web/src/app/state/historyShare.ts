import { HistoryShare } from '../../backend/protocol.gen';
import { onSignInsChanged } from './signIns';

/**
 * What became of the keys of a room's earlier messages after an invite, per
 * account, room and invitee, for this session of the page. It lives outside
 * any component, so the Try Again offer and its answer stay wherever the
 * invite was sent from and whichever screen shows the invitee next.
 */

export type HistoryShareState =
  /** What the last attempt that finished says. */
  | { status: 'done'; share: HistoryShare }
  /** Trying again, after `share`, which was not done. */
  | { status: 'sharing'; share: HistoryShare };

// `state` is absent while the first invite is on its way.
type Entry = { state?: HistoryShareState; attempt: number };

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
// Every invite and every Try Again is an attempt of its own, taken before it
// is sent; only the latest one for an invitee may say what became of the
// keys. Forgetting an account drops its entries, and with them the attempts
// still on their way.
let attempts = 0;

const keyOf = (account: string, roomId: string, userId: string): string =>
  JSON.stringify([account, roomId, userId]);

const notify = () => listeners.forEach((listener) => listener());

/** Takes the next attempt for `key`, showing `state` until it settles. */
const begin = (key: string, state: HistoryShareState | undefined): number => {
  attempts += 1;
  entries.set(key, { state, attempt: attempts });
  notify();
  return attempts;
};

/** Settles `attempt` with `state`, unless a newer attempt or a forget came first. */
const settle = (key: string, attempt: number, state: HistoryShareState | undefined) => {
  if (entries.get(key)?.attempt !== attempt) return;
  if (state) entries.set(key, { state, attempt });
  else entries.delete(key);
  notify();
};

export const subscribeHistoryShare = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const historyShareState = (
  account: string,
  roomId: string,
  userId: string
): HistoryShareState | undefined => entries.get(keyOf(account, roomId, userId))?.state;

/** Whether Try Again has nothing to add: the keys are where they can go, or can go no more. */
export const historyShareDone = (share: HistoryShare): boolean =>
  share.t === 'sent' || share.t === 'noKeys' || share.t === 'tooLate';

/**
 * Sends an invite through `invite`, which answers what became of the keys,
 * or nothing when the room's history is not for new members, and records
 * that. A new invite supersedes an earlier one or a Try Again still on its
 * way: until it is answered, what the last one said stays shown, no longer
 * as trying again. An invite that fails leaves what was there; its error is
 * the caller's.
 */
export const sendInvite = async (
  account: string,
  roomId: string,
  userId: string,
  invite: () => Promise<HistoryShare | undefined>
): Promise<HistoryShare | undefined> => {
  const key = keyOf(account, roomId, userId);
  const shown = entries.get(key)?.state;
  const attempt = begin(key, shown && { status: 'done', share: shown.share });
  let history: HistoryShare | undefined;
  try {
    history = await invite();
  } catch (error) {
    settle(key, attempt, shown && { status: 'done', share: shown.share });
    throw error;
  }
  settle(key, attempt, history && { status: 'done', share: history });
  return history;
};

const reasonOf = (error: unknown): string =>
  error instanceof Error && error.message ? error.message : String(error);

/**
 * Sends the keys again through `share`, when the first share did not
 * complete (it failed, or went to some devices only). A Try Again started
 * while another is on its way supersedes it: whichever finishes, only the
 * newest attempt's answer is kept. `shown`: what the page says of them by
 * now, where it knows that otherwise than from this session.
 */
export const shareHistoryAgain = async (
  account: string,
  roomId: string,
  userId: string,
  share: () => Promise<HistoryShare>,
  shown?: HistoryShare
): Promise<void> => {
  const key = keyOf(account, roomId, userId);
  const current: HistoryShareState | undefined = shown
    ? { status: 'done', share: shown }
    : entries.get(key)?.state;
  if (!current || (current.status === 'done' && historyShareDone(current.share))) return;
  const attempt = begin(key, { status: 'sharing', share: current.share });
  let next: HistoryShare;
  try {
    next = await share();
  } catch (error) {
    next = { t: 'failed', error: reasonOf(error) };
  }
  settle(key, attempt, { status: 'done', share: next });
};

/** Forgets everything recorded for an account that is signed out. */
export const forgetHistoryShares = (account: string) => {
  const prefix = JSON.stringify([account]).slice(0, -1);
  let changed = false;
  [...entries.keys()].forEach((key) => {
    if (key.startsWith(`${prefix},`)) {
      entries.delete(key);
      changed = true;
    }
  });
  if (changed) notify();
};

// What a sign-in that ended sent goes in every view: a later sign-in of the
// same user starts afresh.
onSignInsChanged(({ ended }) => ended.forEach(({ account }) => forgetHistoryShares(account)));

const deviceCount = (devices: number): string => (devices === 1 ? 'one' : `${devices}`);

/**
 * What the page says about `share` for the invitee `userId`, their ID or what
 * they are called: what is known, no more.
 */
export const historyShareText = (share: HistoryShare, userId: string): string => {
  switch (share.t) {
    case 'sent':
      return `The keys of the room's earlier messages were sent to ${deviceCount(
        share.devices
      )} of ${userId}'s devices.`;
    case 'noKeys':
      return "There were no keys to share for the room's earlier messages.";
    case 'sentInPart':
      return `The keys of the room's earlier messages were sent to ${deviceCount(
        share.devices
      )} of ${userId}'s devices, then sending stopped: ${
        share.error
      }. Try again to send them to all of them.`;
    case 'identityReplaced':
      return `Dirac sent the invite but hasn’t shared earlier messages. Verify ${userId}’s new identity to share them. Send Anyway marks them as unverified in every room and may also share pending messages, history from other rooms and call keys. Share within 7 days of the invite and no later than 24 hours after they join.`;
    case 'tooLate':
      return `${userId} joined more than 24 hours ago. It’s too late to share earlier messages through this invite. They can read messages sent since they joined.`;
    default:
      return `The keys of the room's earlier messages could not be sent to ${userId}: ${share.error}`;
  }
};
