import type {
  EventItem,
  SendFailure,
  SendState,
  SendWaitReason,
} from '../../../../backend/protocol.gen';
import { TimeZone, timeLocaleClock } from '../../../utils/time';

/**
 * How long after the user sent a message Dirac's own tries stay quiet: it
 * only says "Sending…". After that, it says why it is not sent yet.
 */
export const QUIET_FOR_MS = 45_000;

/** A local echo Dirac sends by itself, whatever went wrong so far. */
export type UnsentState = Extract<SendState, { t: 'pending' | 'waiting' | 'retrying' }>;

export type FailedState = Extract<SendState, { t: 'failed' }>;

/** The state of a message Dirac is still sending by itself, if it is. */
export const unsentState = (item: EventItem): UnsentState | undefined => {
  const state = item.sendState;
  return state && state.t !== 'failed' && state.t !== 'sent' ? state : undefined;
};

/** The state of a message Dirac gave up on, or needs the user for. */
export const failedState = (item: EventItem): FailedState | undefined =>
  item.sendState?.t === 'failed' ? item.sendState : undefined;

const waitReasonText = (reason: SendWaitReason): string | undefined => {
  switch (reason.t) {
    case 'refused':
      return 'your homeserver is busy or limiting requests';
    case 'noAnswer':
      return 'your homeserver did not answer in time';
    case 'noConnection':
      return 'no connection to your homeserver';
    case 'status':
      return `your homeserver answered with error ${reason.code}`;
    case 'storage':
      return "this device's storage cannot be read";
    case 'encryptionCheck':
      return 'your homeserver could not say whether this room is encrypted';
    case 'encryption':
      return "waiting for this room's encryption";
    case 'earlier':
      return 'an earlier message in this room was not sent and has to be retried or deleted first';
    default:
      return undefined;
  }
};

/** Why a message is not sent yet, and what Dirac does about it. */
export const notSentYetText = (state: UnsentState, zone: TimeZone): string => {
  if (state.t === 'pending') {
    return 'Waiting for your homeserver to respond or for an earlier message to finish sending.';
  }
  const reason = waitReasonText(state.reason);
  const why = reason ? ` ${reason.charAt(0).toUpperCase()}${reason.slice(1)}.` : '';
  if (state.t === 'retrying') return `Retrying now.${why}`;
  if (state.until === undefined) return `Not sent yet.${why}`;
  const at = timeLocaleClock(state.until, zone);
  return state.forHomeserver
    ? `Waiting for your homeserver.${why} Retrying by ${at}.`
    : `Not sent yet.${why} Retrying at ${at}.`;
};

/**
 * What a message Dirac is still sending says under it, if anything. `late`:
 * the quiet time is over. `shown`: it said something before, which stays
 * until it is sent. An upload says how far it is in its own bar.
 */
export const sendingText = (
  state: UnsentState,
  {
    late,
    shown,
    uploading,
    zone,
  }: {
    late: boolean;
    shown: boolean;
    uploading: boolean;
    zone: TimeZone;
  }
): string | undefined => {
  if (state.t === 'pending' && state.progress) return undefined;
  // One in front of it already says that it failed: no try of Dirac's ends this.
  const blocked = state.t === 'waiting' && state.reason.t === 'earlier' && !uploading;
  if (late || blocked) return notSentYetText(state, zone);
  if (uploading) return undefined;
  return shown || state.t !== 'pending' ? 'Sending…' : undefined;
};

/**
 * Whether sending it once more can help: not where it is held for somebody's
 * identity, which the user answers for first.
 */
export const canResend = (item: EventItem): boolean => {
  const failed = failedState(item);
  return !!failed && failed.reason.t !== 'identityReplaced';
};

/**
 * Why Dirac gave up on a message, or on an edit of one (`edit`), and what the
 * user can do.
 */
export const failedText = (
  reason: SendFailure,
  remove: 'delete' | 'cancel' = 'delete',
  edit = false
): string => {
  const what = edit ? 'Failed to send your edit' : 'Failed to send';
  switch (reason.t) {
    case 'tooLarge':
      return `${what}: too large for your homeserver. ${
        edit ? 'Cancel' : 'Delete'
      } it and send something smaller`;
    case 'forbidden':
      return `${what}: your homeserver does not let you send this here. Retry once you are allowed to, or ${remove} it`;
    case 'signedOut':
      return `${what}: your homeserver no longer accepts this login. Copy what you want to keep, then log in again`;
    case 'encryptionRefused':
      return `${what}. A room admin needs to turn on encryption. Dirac will then send this automatically.`;
    case 'reattach':
      return 'The file was uploaded without encryption. This room is now encrypted, so the message wasn’t sent. Delete the message and attach the file again.';
    case 'fileMissing':
      return 'Failed to send: the file is no longer on this device. Delete this and attach it again';
    case 'tooOld':
      return `${what}. Dirac stopped retrying after seven days. Retry or ${remove} it.`;
    case 'refused':
      return `${what}: your homeserver refused it with error ${reason.code}. Retry or ${remove} it`;
    default:
      return `${what}: the reason is not known. Retry or ${remove} it`;
  }
};
