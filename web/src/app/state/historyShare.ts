import { HistoryShare } from '../../backend/protocol.gen';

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

type Entry = { state: HistoryShareState; attempt: number };

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
// Every invite and every Try Again is an attempt of its own; only the
// latest one for an invitee may say what became of the keys.
let attempts = 0;

const keyOf = (account: string, roomId: string, userId: string): string =>
  JSON.stringify([account, roomId, userId]);

const notify = () => listeners.forEach((listener) => listener());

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

/** Whether the keys are where they can go: Try Again has nothing to add. */
export const historyShareDone = (share: HistoryShare): boolean =>
  share.t === 'sent' || share.t === 'noKeys';

/**
 * Records how an invite went: `history` is what became of the keys, or
 * nothing when the room's history is not for new members. A new invite
 * replaces whatever an earlier one, or a Try Again still on its way, left.
 */
export const inviteSent = (
  account: string,
  roomId: string,
  userId: string,
  history: HistoryShare | undefined
) => {
  attempts += 1;
  const key = keyOf(account, roomId, userId);
  if (history) entries.set(key, { state: { status: 'done', share: history }, attempt: attempts });
  else entries.delete(key);
  notify();
};

const reasonOf = (error: unknown): string =>
  error instanceof Error && error.message ? error.message : String(error);

/**
 * Sends the keys again through `share`, when the first share did not
 * complete (it failed, or went to some devices only). A Try Again started
 * while another is on its way supersedes it: whichever finishes, only the
 * newest attempt's answer is kept.
 */
export const shareHistoryAgain = async (
  account: string,
  roomId: string,
  userId: string,
  share: () => Promise<HistoryShare>
): Promise<void> => {
  const key = keyOf(account, roomId, userId);
  const current = entries.get(key);
  if (!current || (current.state.status === 'done' && historyShareDone(current.state.share))) {
    return;
  }
  attempts += 1;
  const attempt = attempts;
  entries.set(key, { state: { status: 'sharing', share: current.state.share }, attempt });
  notify();
  let next: HistoryShare;
  try {
    next = await share();
  } catch (error) {
    next = { t: 'failed', error: reasonOf(error) };
  }
  if (entries.get(key)?.attempt !== attempt) return;
  entries.set(key, { state: { status: 'done', share: next }, attempt });
  notify();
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

const deviceCount = (devices: number): string => (devices === 1 ? 'one' : `${devices}`);

/** What the page says about `share` for the invitee `userId`: what is known, no more. */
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
    default:
      return `The keys of the room's earlier messages could not be sent to ${userId}: ${share.error}`;
  }
};
