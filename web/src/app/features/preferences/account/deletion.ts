import type { Deactivated, DeletionLook, DeletionState } from '../../../../backend/protocol.gen';
import { BackendError } from '../../../../backend/client';

/** Where deleting an account stands, as its window shows it. */
export type Step =
  /** Nothing is asked of the homeserver. */
  | { t: 'ask' }
  /** Another window of Dirac waits for the answer. */
  | { t: 'otherWindow' }
  /** The homeserver deleted it, and it goes from this device now. */
  | { t: 'going' }
  /** The homeserver deleted it, and its removal from this device stopped. */
  | { t: 'stopped'; error?: string }
  /** The homeserver deleted it, and this device could not note that. */
  | { t: 'unrecorded'; error?: string }
  /** The homeserver deleted it, and this device is signed in to it anew. */
  | { t: 'replaced' }
  | { t: 'refused'; reason: string }
  /** No answer that says either; `look` is what was found right after. */
  | { t: 'notKnown'; look?: DeletionLook }
  /** Only a page of the account's provider deletes it. */
  | { t: 'page' };

/**
 * Whether nobody knows if the account was deleted. Whoever then removes it
 * from this device is told so first.
 */
export const unresolvedDeletion = (deletion: DeletionState | undefined): boolean =>
  deletion !== undefined && deletion !== 'confirmed';

export const stepOfLook = (look: DeletionLook): Step =>
  look === 'deleted' ? { t: 'going' } : { t: 'notKnown', look };

/** What the homeserver's answer leads to. Only its own yes says "deleted". */
export const stepOfAnswer = (answer: Deactivated): Step => {
  switch (answer.t) {
    case 'closed':
      if (!answer.recorded) return { t: 'unrecorded', error: answer.error };
      return answer.removed ? { t: 'going' } : { t: 'stopped', error: answer.error };
    case 'replaced':
      return { t: 'replaced' };
    case 'refused':
      return { t: 'refused', reason: answer.reason };
    case 'notOffered':
      return { t: 'page' };
    case 'unknown':
      return stepOfLook(answer.look);
    default:
      return { t: 'notKnown' };
  }
};

const stepOfNote = (noted: DeletionState | undefined): Step => {
  switch (noted) {
    case undefined:
      return { t: 'ask' };
    case 'underWay':
      return { t: 'otherWindow' };
    case 'confirmed':
      return { t: 'unrecorded' };
    case 'onProviderPage':
      return { t: 'page' };
    default:
      return { t: 'notKnown' };
  }
};

/** What failed before anything was asked for, or was the user giving up. */
const NOTHING_SENT: ReadonlySet<string> = new Set([
  'matrix',
  'cancelled',
  'conflict',
  'storage',
  'not_found',
  'unsupported',
  'bad_request',
]);

/** Whether a failure says that nothing was deleted; any other leaves it open. */
export const nothingSent = (error: unknown): boolean =>
  error instanceof BackendError && NOTHING_SENT.has(error.code);

/**
 * What the window shows: what came of the attempt made in it, or, without
 * one, what this device has noted of the account (`noted`).
 */
export const shownStep = ({
  own,
  noted,
  sending,
  /** The note was there since the last attempt from here. */
  wasNoted,
  /** The attempt from here is over, and its note may still be on its way out. */
  justOver,
}: {
  own?: Step;
  noted?: DeletionState;
  sending: boolean;
  wasNoted: boolean;
  justOver: boolean;
}): Step => {
  if (sending) return { t: 'ask' };
  // A later look found the account at work and took the note away.
  const settled = wasNoted && noted === undefined;
  // The answer that was still waited for at the last look got lost since.
  if (own?.t === 'notKnown' && own.look === 'underWay' && noted === 'notKnown') {
    return stepOfNote(noted);
  }
  if (own && !(settled && own.t === 'notKnown')) return own;
  return stepOfNote(justOver && noted === 'underWay' ? undefined : noted);
};
