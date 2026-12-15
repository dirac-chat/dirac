import React from 'react';
import { Box, Text, color } from 'folds';
import type { DeletionState } from '../../../../backend/protocol.gen';

/**
 * Whether a deletion of the account's sign-in is unresolved: asked for, and
 * neither refused by the homeserver nor confirmed. Every screen that offers
 * to remove the account from this device says so then, whatever the state
 * of its session.
 */
export const unresolvedDeletion = (deletion: DeletionState | undefined): boolean =>
  deletion === 'underWay' || deletion === 'notKnown' || deletion === 'onProviderPage';

/** Where the account's session stands since the deletion was asked for. */
export type SessionSince = 'ended' | 'expired' | 'startFailed' | 'working';

const sinceText: Record<SessionSince, string> = {
  ended: 'this device has since been signed out',
  expired: "this device's session has since expired",
  startFailed: 'Dirac has since been unable to start the account on this device',
  working: 'the account still works on this device for now',
};

type DeletionNotKnownProps = {
  who: string;
  /** Asked on the page of the homeserver's account provider, not by Dirac. */
  page?: boolean;
  since: SessionSince;
};

/**
 * What the user is told while a deletion they asked for is unresolved, on
 * every screen that offers to remove the account from this device: a
 * homeserver ends the sessions of an account it deletes, and also ends them
 * for other reasons, so only logging in again tells. Said before anything of
 * the account is removed from this device, which is the second choice.
 */
export function DeletionNotKnown({ who, page, since }: DeletionNotKnownProps) {
  return (
    <Box direction="Column" gap="300" data-testid="deletion-not-known">
      <Text size="T300">
        <b>{`Dirac does not know whether ${who} was deleted.`}</b>
      </Text>
      <Text size="T300">
        {page
          ? `You opened your account provider's page to delete it, and ${sinceText[since]}. Dirac cannot confirm a deletion made there.`
          : `The answer got lost, and ${sinceText[since]}.`}
      </Text>
      <Text size="T300">
        Try logging in again. If it works, the account still exists. If it is refused, the reason
        may not say whether the account was deleted.
      </Text>
      <Text size="T300" style={{ color: color.Critical.Main }}>
        If you remove it from this device instead, you may lose access to encrypted messages whose
        keys are only here, in no key backup, exported key file or other verified device, also if
        the account still exists.
      </Text>
    </Box>
  );
}

type RemoveFailedTextProps = {
  who: string;
  error: unknown;
  /** Its removal was not recorded: Dirac forgets the answer when it closes. */
  unrecorded?: boolean;
};

/**
 * The homeserver deleted the account, and removing it from this device
 * stopped part way, or could not even be recorded.
 */
export function RemoveFailedText({ who, error, unrecorded }: RemoveFailedTextProps) {
  const why =
    error === undefined ? '' : ` (${(error instanceof Error && error.message) || String(error)})`;
  return (
    <Box direction="Column" gap="200" data-testid="delete-account-remove-failed">
      <Text size="T300">
        <b>{`Your homeserver deleted ${who}.`}</b>
      </Text>
      <Text size="T300">
        {unrecorded
          ? `Dirac could not note this on this device${why}, so nothing of the account has been removed from it yet. Try again: if Dirac closes first, it will only know that it asked for the deletion.`
          : `Dirac could not finish removing it from this device${why}. Dirac tries again when it starts.`}
      </Text>
    </Box>
  );
}
