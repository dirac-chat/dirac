import type { Deactivated, DeletionLook } from '../../../../backend/protocol.gen';

/** The dialog's own view of a deletion that answered, beside the record. */
export type Outcome =
  | { t: 'gaveUp' }
  | { t: 'notOffered' }
  | { t: 'deleted' }
  | { t: 'replaced' }
  | { t: 'unrecorded'; error?: string }
  | { t: 'refused'; reason: string }
  | { t: 'unknown'; look: DeletionLook | 'unchecked' };

/**
 * What an answer of `account.deactivate` (or `account.finishDeletion`)
 * means. Only an explicit answer counts: a deletion only for `closed`, and
 * anything Dirac does not recognize is not known, never deleted.
 */
export const outcomeOf = (answer: Deactivated | undefined): Outcome => {
  if (answer === undefined) return { t: 'gaveUp' };
  switch (answer.t) {
    case 'closed':
      if (answer.recorded === true) return { t: 'deleted' };
      if (answer.recorded === false) return { t: 'unrecorded', error: answer.error };
      return { t: 'unknown', look: 'unchecked' };
    case 'notOffered':
      return { t: 'notOffered' };
    case 'replaced':
      return { t: 'replaced' };
    case 'unknown':
      return { t: 'unknown', look: answer.look };
    case 'refused':
      return typeof answer.reason === 'string'
        ? { t: 'refused', reason: answer.reason }
        : { t: 'unknown', look: 'unchecked' };
    default:
      return { t: 'unknown', look: 'unchecked' };
  }
};

type NotePage = (
  name: 'account.notePageDeletion',
  params: { signIn: string; opening: boolean }
) => Promise<unknown>;

/**
 * Opens the provider's page that deletes the account, recorded first (as
 * opened for this sign-in), and when it did not open (the user declined it,
 * or it failed) the record is what it was before: one of an earlier opening
 * stays. True when it opened, false when declined,
 * and what went wrong otherwise.
 */
export const openProviderPage = async (
  command: NotePage,
  signIn: string,
  url: string,
  open: (url: string) => Promise<boolean>
): Promise<boolean | { failed: unknown }> => {
  try {
    await command('account.notePageDeletion', { signIn, opening: true });
  } catch (failed) {
    return { failed };
  }
  let outcome: boolean | { failed: unknown };
  try {
    outcome = await open(url);
  } catch (failed) {
    outcome = { failed };
  }
  if (outcome !== true) {
    await command('account.notePageDeletion', { signIn, opening: false }).catch(() => undefined);
  }
  return outcome;
};
